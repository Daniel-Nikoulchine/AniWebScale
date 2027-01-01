import { Conv2d, Overlay } from 'anime4k-webgpu/core';
import { FusedConv2d, FusedDepthPipeline } from '../core/fused-conv';
import {
  anime4kDeviceHasShaderF16,
  expandSingleDepthConvShader,
  foldShaderIntoOrigin,
  fuseConvShaders,
  optimizeConvShader,
  stripOutOfBoundsGuard,
} from './wgsl-rewrite';
import type {
  Anime4KPipeline,
  GeneratedKernelSet,
  PipelineConstructor,
} from '../core/pipeline-types';

interface PipelineDescriptor {
  device: GPUDevice;
  inputTexture: GPUTexture;
  params?: { [key: string]: unknown } | undefined;
}

type OverlayKind = 'soft' | 'depth';

interface NetworkTopology {
  readonly prefix: string;
  readonly layers: number;
  readonly kernelsPerLayer: 1 | 3;
  readonly finalKernels: 1 | 3;
  readonly overlay: OverlayKind;
  readonly concatFromLayer: number;
  readonly includesSource: boolean;
}

const TOPOLOGIES: Record<string, NetworkTopology> = {
  CNNSoftUL: {
    prefix: 'soft_ul',
    layers: 8,
    kernelsPerLayer: 3,
    finalKernels: 1,
    overlay: 'soft',
    concatFromLayer: 3,
    includesSource: true,
  },
  DenoiseCNNx2M: {
    prefix: 'denoise_m',
    layers: 7,
    kernelsPerLayer: 1,
    finalKernels: 1,
    overlay: 'depth',
    concatFromLayer: 0,
    includesSource: false,
  },
  DenoiseCNNx2UL: {
    prefix: 'denoise_ul',
    layers: 7,
    kernelsPerLayer: 3,
    finalKernels: 3,
    overlay: 'depth',
    concatFromLayer: 2,
    includesSource: false,
  },
};

function layerKeys(topology: NetworkTopology, layer: number): string[] {
  const prefix = layer === 0 ? 'conv2dtf' : `conv2d${layer}tf`;
  return [prefix, `${prefix}1`, `${prefix}2`].slice(0, topology.kernelsPerLayer);
}

function finalKeys(topology: NetworkTopology): string[] {
  if (topology.finalKernels === 1) return ['conv2dlasttf'];
  return ['conv2dlasttf', 'conv2dlasttf1', 'conv2dlasttf2'];
}

abstract class GeneratedPipeline implements Anime4KPipeline {
  protected pipelines: Anime4KPipeline[] = [];

  public async prepare(): Promise<void> {
    await Promise.all(this.pipelines.map(pipeline => pipeline.prepare?.() ?? Promise.resolve()));
  }

  public pass(encoder: GPUCommandEncoder): void {
    this.pipelines.forEach(pipeline => pipeline.pass(encoder));
  }

  public getOutputTexture(): GPUTexture {
    return this.pipelines[this.pipelines.length - 1]!.getOutputTexture();
  }

  public destroy(): void {
    this.pipelines.forEach(pipeline => pipeline.destroy?.());
  }

  protected conv(
    device: GPUDevice,
    inputTextures: GPUTexture[],
    shaderWGSL: string,
    name: string,
  ): Anime4KPipeline {
    const pipeline = new Conv2d({ device, inputTextures, shaderWGSL: stripOutOfBoundsGuard(shaderWGSL), name });
    this.pipelines.push(pipeline);
    return pipeline;
  }

  protected convGroup(
    device: GPUDevice,
    inputTextures: GPUTexture[],
    shaders: string[],
    name: string,
  ): GPUTexture[] {
    const fusedCode = shaders.length > 1 ? fuseConvShaders(shaders, {
      halfMat: anime4kDeviceHasShaderF16(device),
      architecture: device.adapterInfo?.architecture,
    }) : null;
    if (fusedCode) {
      const fused = new FusedConv2d({ device, inputTextures, shaders, name, fused: fusedCode });
      this.pipelines.push(fused);
      return fused.outputTextures;
    }
    return shaders.map((shader, index) =>
      this.conv(device, inputTextures, shader, shaders.length === 1 ? name : `${name}_${index}`).getOutputTexture());
  }

  protected assemble(
    device: GPUDevice,
    inputTexture: GPUTexture,
    kernels: GeneratedKernelSet,
    topology: NetworkTopology,
    softOutput?: string,
  ): void {
    const layers: GPUTexture[][] = [];
    for (let layer = 0; layer < topology.layers; layer += 1) {
      const inputs = layer === 0 ? [inputTexture] : layers[layer - 1]!;
      layers.push(this.convGroup(
        device,
        inputs,
        layerKeys(topology, layer).map(key => kernels[key]!),
        `${topology.prefix}_conv_${layer}`,
      ));
    }

    const features = topology.includesSource
      ? [inputTexture, ...layers.slice(topology.concatFromLayer).flat()]
      : layers.slice(topology.concatFromLayer).flat();
    if (topology.overlay === 'soft') {
      if (!softOutput) throw new Error(`${topology.prefix} requires its generated soft output shader.`);
      const optimized = optimizeConvShader(softOutput, {
        halfMat: anime4kDeviceHasShaderF16(device) && device.adapterInfo?.architecture === 'rdna-2',
        architecture: device.adapterInfo?.architecture,
      }) ?? softOutput;
      const folded = foldShaderIntoOrigin(optimized, 'MAIN_tex');
      if (folded) {
        this.conv(device, features, folded, `${topology.prefix}_output`);
        return;
      }
      const outputs = this.convGroup(device, features, [optimized], `${topology.prefix}_output`);
      this.pipelines.push(new Overlay({
        device,
        inputTextures: [inputTexture, outputs[0]!],
        outputTextureSize: [inputTexture.width, inputTexture.height],
        name: `${topology.prefix}_overlay`,
      }));
      return;
    }

    const finalShaders = finalKeys(topology).map(key => kernels[key]!);
    const expanded = finalShaders.length === 3
      ? fuseConvShaders(finalShaders, { expandDepth: true, halfMat: anime4kDeviceHasShaderF16(device) })
      : finalShaders.length === 1
        ? expandSingleDepthConvShader(finalShaders[0]!)
        : null;
    if (expanded) {
      this.pipelines.push(new FusedDepthPipeline({
        device,
        inputTextures: features,
        originTexture: inputTexture,
        shaderWGSL: expanded,
        name: `${topology.prefix}_output`,
      }));
      return;
    }
    const outputs = this.convGroup(device, features, finalShaders, `${topology.prefix}_output`);
    this.pipelines.push(new FusedDepthPipeline({
      device,
      inputTextures: outputs.length === 3 ? outputs : [outputs[0]!, outputs[0]!, outputs[0]!],
      originTexture: inputTexture,
      name: `${topology.prefix}_depth_overlay`,
    }));
  }
}

function pipelineFromTopology(
  topology: NetworkTopology,
  kernels: GeneratedKernelSet,
  softOutput?: string,
): PipelineConstructor {
  return class extends GeneratedPipeline {
    constructor({ device, inputTexture }: PipelineDescriptor) {
      super();
      this.assemble(device, inputTexture, kernels, topology, softOutput);
    }
  };
}

export function createGeneratedPipelineClass(
  className: 'CNNSoftUL' | 'DenoiseCNNx2M' | 'DenoiseCNNx2UL',
  kernels: GeneratedKernelSet,
  softOutput?: string,
): PipelineConstructor {
  return pipelineFromTopology(TOPOLOGIES[className]!, kernels, softOutput);
}
