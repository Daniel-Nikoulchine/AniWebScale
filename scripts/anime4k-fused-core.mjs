const ENCODE_COMPUTE = `
function encodeCompute(encoder,pipeline,group,width,height){
  const dispatch=coreState().shaderPolicy?.dispatchCompute;
  if(dispatch){
    dispatch(encoder,pipeline,group,width,height);
    return;
  }
  const pass=encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0,group);
  pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));
  pass.end();
}
`;

export const CONV2D_MODULE = String.raw`(r,e)=>{
Object.defineProperty(e,"__esModule",{value:!0});
function coreState(){const key=Symbol.for("aniwebscale.core.v1");let s=globalThis[key];if(!s){s={byDevice:new WeakMap(),producerByTexture:new WeakMap()};globalThis[key]=s;}return s;}
${ENCODE_COMPUTE}
function shaderPolicy(){const s=coreState();return s.shaderPolicy||null;}
function deviceHalfMat(device){return !!(device.features&&typeof device.features.has==="function"&&device.features.has("shader-f16"));}
function sameTextures(a,b){return a.length===b.length&&a.every((t,i)=>t===b[i]);}
class Conv2d{
  constructor(options){
    const device=options.device,name=options.name||"conv2d",inputTextures=options.inputTextures,shaderWGSL=options.shaderWGSL;
    if(!inputTextures||inputTextures.length===0)throw new Error(name+": 0 input textures for conv2d.");
    if(shaderWGSL===undefined)throw new Error(name+": shader not defined.");
    this.device=device;
    this.name=name;
    this.inputTextures=[].concat(inputTextures);
    this.shaderWGSL=shaderWGSL;
    this.outputTexture=device.createTexture({label:name+": conv2d_texture",size:[inputTextures[0].width,inputTextures[0].height,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING});
    this._pipeline=null;
    this._bindGroup=null;
    this._lastEncoder=null;
    this._fold=null;
    this._depthFold=null;
    this._group=null;
    this._groupChecked=false;
    const state=coreState();
    let queue=state.byDevice.get(device);
    if(!queue){queue=[];state.byDevice.set(device,queue);}
    queue.push(this);
    state.producerByTexture.set(this.outputTexture,{kind:"conv",instance:this});
  }
  _groupBase(){const policy=shaderPolicy();return policy?policy.convGroupBase(this.shaderWGSL):null;}
  _fusionGroup(encoder){
    if(this._groupChecked)return this._group;
    this._groupChecked=true;
    this._group=null;
    const policy=shaderPolicy();
    if(!policy)return null;
    const base=this._groupBase();
    if(!base||base.index!==0)return null;
    const queue=coreState().byDevice.get(this.device)||[];
    const start=queue.indexOf(this);
    if(start===-1)return null;
    const members=[this];
    for(let i=start+1;i<queue.length;i++){
      const candidate=queue[i];
      if(encoder&&candidate._lastEncoder===encoder)break;
      if(!sameTextures(candidate.inputTextures,this.inputTextures))break;
      const candidateBase=candidate._groupBase();
      if(!candidateBase||candidateBase.base!==base.base||candidateBase.index!==members.length)break;
      members.push(candidate);
    }
    if(members.length<2)return null;
    const fused=policy.fuseConvShaders(members.map(member=>member.shaderWGSL),{halfMat:deviceHalfMat(this.device),architecture:this.device.adapterInfo?.architecture});
    if(!fused)return null;
    const group={members:members,fusedShader:fused,inputs:this.inputTextures};
    members.forEach(member=>{member._group=group;member._groupChecked=true;});
    return group;
  }
  _buildPipeline(encoder,prepare=false){
    if(this._pipeline)return;
    const policy=shaderPolicy();
    let shader=this.shaderWGSL;
    let sampledTextures=this.inputTextures;
    let storageTextures=[this.outputTexture];
    let depthOriginTexture=null;
    const group=this._fusionGroup(encoder);
    if(group){
      shader=group.fusedShader;
      sampledTextures=group.inputs;
      storageTextures=group.members.map(member=>member.outputTexture);
    }

    const depth=this._depthFold;
    if(depth&&depth._fold&&!depth._pipeline&&sampledTextures.length<16){
      let expanded=null;
      if(group&&group.members.length===3&&sameTextures(depth.inputTextures,storageTextures)){
        expanded=policy.fuseConvShaders(group.members.map(member=>member.shaderWGSL),{expandDepth:true,halfMat:deviceHalfMat(this.device)});
      }else if(!group&&depth.inputTextures.every(texture=>texture===this.outputTexture)){
        expanded=policy?.expandSingleDepthConvShader(shader);
      }
      if(expanded){
        shader=expanded;
        storageTextures=[depth._fold.targetTexture];
        depthOriginTexture=depth._fold.originTexture;
        depth._foldedIntoConv=this;
      }
    }

    if(!group&&!depthOriginTexture&&policy)shader=policy.optimizeConvShader(shader,{halfMat:deviceHalfMat(this.device)&&this.device.adapterInfo?.architecture==="rdna-2",architecture:this.device.adapterInfo?.architecture})||shader;
    if(this._fold){
      const existingIndex=sampledTextures.indexOf(this._fold.originTexture);
      const origin=existingIndex>=0?shader.match(new RegExp("@group\\(0\\)\\s+@binding\\("+existingIndex+"\\)\\s+var\\s+(\\w+):\\s*texture_2d<f32>;"))?.[1]:undefined;
      const folded=!group&&!depthOriginTexture&&policy&&(existingIndex<0||origin)
        ?policy.foldShaderIntoOrigin(shader,origin)
        :null;
      if(folded){
        shader=folded;
        if(!origin)sampledTextures=[...sampledTextures,this._fold.originTexture];
        storageTextures=[this._fold.targetTexture];
      }else{
        this._fold.overlay._folded=false;
      }
    }
    if(policy)shader=policy.stripOutOfBoundsGuard(shader);
    const module=this.device.createShaderModule({label:this.name+": conv2dModule",code:shader});
    const entries=[];
    sampledTextures.forEach((texture,i)=>{entries.push({binding:i,visibility:GPUShaderStage.COMPUTE,texture:{}});});
    let nextBinding=sampledTextures.length;
    const bindEntries=sampledTextures.map((texture,i)=>({binding:i,resource:texture.createView()}));
    if(depthOriginTexture){
      const sampler=this.device.createSampler({magFilter:"linear",minFilter:"linear"});
      entries.push({binding:nextBinding,visibility:GPUShaderStage.COMPUTE,sampler:{}});
      bindEntries.push({binding:nextBinding,resource:sampler});
      nextBinding+=1;
      entries.push({binding:nextBinding,visibility:GPUShaderStage.COMPUTE,texture:{}});
      bindEntries.push({binding:nextBinding,resource:depthOriginTexture.createView()});
      nextBinding+=1;
    }
    storageTextures.forEach((texture,i)=>{
      entries.push({binding:nextBinding+i,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:"rgba16float"}});
      bindEntries.push({binding:nextBinding+i,resource:texture.createView()});
    });
    const layout=this.device.createBindGroupLayout({label:this.name+": conv2d bind group layout",entries:entries});
    this._bindGroup=this.device.createBindGroup({label:this.name+": bind group",layout:layout,entries:bindEntries});
    const descriptor={label:this.name+": pipeline",layout:this.device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module:module,entryPoint:"computeMain"}};
    if(prepare)return this.device.createComputePipelineAsync(descriptor).then(pipeline=>{this._pipeline=pipeline;});
    this._pipeline=this.device.createComputePipeline(descriptor);
  }
  async prepare(){
    if(this._group&&this._group.members[0]!==this)return;
    return this._buildPipeline(undefined,true);
  }
  updateParam(){throw new Error("Method not implemented.");}
  pass(encoder){
    if(this._lastEncoder===encoder)return;
    this._buildPipeline(encoder);
    this._lastEncoder=encoder;
    if(this._group)this._group.members.forEach(member=>{member._lastEncoder=encoder;});
    const queue=coreState().byDevice.get(this.device);
    if(queue){const index=queue.indexOf(this);if(index>0)queue.splice(0,index);}
    encodeCompute(encoder,this._pipeline,this._bindGroup,this.outputTexture.width,this.outputTexture.height);
  }
  getOutputTexture(){return this.outputTexture;}
  destroy(){try{this.outputTexture.destroy();}catch(error){void 0;}}
}
e.Conv2d=Conv2d;}`;

const DEPTH_WGSL_LINES = [
  '@group(0) @binding(0) var tex_0: texture_2d<f32>;',
  '@group(0) @binding(1) var tex_1: texture_2d<f32>;',
  '@group(0) @binding(2) var tex_2: texture_2d<f32>;',
  '@group(0) @binding(3) var tex_out: texture_storage_2d<rgba16float, write>;',
  'fn colorAt(texture: texture_2d<f32>, x: u32, y: u32) -> vec4<f32> {',
  '  return textureLoad(texture, vec2u(x, y), 0);',
  '}',
  '@compute',
  '@workgroup_size(8, 8)',
  'fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {',
  '  let loc: vec2u = pixel.xy / vec2u(2, 2);',
  '  let sub_loc: vec2u = pixel.xy % vec2u(2, 2);',
  '  let channel: u32 = sub_loc.y * 2 + sub_loc.x;',
  '  let c0: f32 = colorAt(tex_0, loc.x, loc.y)[channel];',
  '  let c1: f32 = colorAt(tex_1, loc.x, loc.y)[channel];',
  '  let c2: f32 = colorAt(tex_2, loc.x, loc.y)[channel];',
  '  let c3: f32 = c2;',
  '  textureStore(tex_out, pixel.xy, vec4f(c0, c1, c2, c3));',
  '}',
];

const DEPTH_OVERLAY_WGSL_LINES = [
  '@group(0) @binding(0) var tex_0: texture_2d<f32>;',
  '@group(0) @binding(1) var tex_1: texture_2d<f32>;',
  '@group(0) @binding(2) var tex_2: texture_2d<f32>;',
  '@group(0) @binding(3) var mySampler: sampler;',
  '@group(0) @binding(4) var tex_origin: texture_2d<f32>;',
  '@group(0) @binding(5) var tex_out: texture_storage_2d<rgba16float, write>;',
  '@compute',
  '@workgroup_size(8, 8)',
  'fn computeMain(@builtin(global_invocation_id) pixel: vec3u) {',
  '  let loc: vec2u = pixel.xy / vec2u(2, 2);',
  '  let sub_loc: vec2u = pixel.xy % vec2u(2, 2);',
  '  let channel: u32 = sub_loc.y * 2 + sub_loc.x;',
  '  let c2: f32 = textureLoad(tex_2, vec2i(loc), 0)[channel];',
  '  let diff: vec4f = vec4f(textureLoad(tex_0, vec2i(loc), 0)[channel], textureLoad(tex_1, vec2i(loc), 0)[channel], c2, c2);',
  '  let dim_out: vec2u = textureDimensions(tex_out);',
  '  let uv: vec2f = (vec2f(pixel.xy) + vec2f(0.5)) / vec2f(dim_out);',
  '  let origin: vec4f = textureSampleLevel(tex_origin, mySampler, uv, 0.0);',
  '  textureStore(tex_out, pixel.xy, origin + diff);',
  '}',
];

export const DEPTH_TO_SPACE_MODULE = String.raw`(r,e)=>{Object.defineProperty(e,"__esModule",{value:!0});
function coreState(){const key=Symbol.for("aniwebscale.core.v1");let s=globalThis[key];if(!s){s={byDevice:new WeakMap(),producerByTexture:new WeakMap()};globalThis[key]=s;}return s;}
${ENCODE_COMPUTE}
const DEPTH_WGSL = __DEPTH_WGSL__;
const DEPTH_OVERLAY_WGSL = __DEPTH_OVERLAY_WGSL__;
class DepthToSpace{
  constructor(options){
    const device=options.device,inputTextures=options.inputTextures,name=options.name||"depth to space";
    if(!inputTextures||inputTextures.length!==3)throw new Error("expect 3 textures for depth2Space, got "+(inputTextures?inputTextures.length:0));
    this.device=device;this.inputTextures=[...inputTextures];this.name=name;
    this.outputTexture=device.createTexture({label:name+": depth_to_space_texture",size:[2*inputTextures[0].width,2*inputTextures[0].height,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING});
    this._fold=null;this._lastEncoder=null;this._pipeline=null;this._bindGroup=null;this._foldedIntoConv=null;
    const state=coreState();
    state.producerByTexture.set(this.outputTexture,{kind:"depth",instance:this});
    const producers=this.inputTextures.map(tex=>state.producerByTexture.get(tex));
    if(producers.every(p=>p&&p.kind==="conv"&&!p.instance._pipeline)){
      producers[0].instance._depthFold=this;
    }
  }
  _build(){
    if(this._pipeline)return;
    if(this._fold){
      const module=this.device.createShaderModule({label:this.name+": depthOverlayModule",code:DEPTH_OVERLAY_WGSL});
      const sampler=this.device.createSampler({magFilter:"linear",minFilter:"linear"});
      const entries=[0,1,2].map(i=>({binding:i,visibility:GPUShaderStage.COMPUTE,texture:{}}));
      entries.push({binding:3,visibility:GPUShaderStage.COMPUTE,sampler:{}});
      entries.push({binding:4,visibility:GPUShaderStage.COMPUTE,texture:{}});
      entries.push({binding:5,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:"rgba16float"}});
      const layout=this.device.createBindGroupLayout({label:this.name+": depth overlay layout",entries});
      this._bindGroup=this.device.createBindGroup({label:this.name+": depth overlay bind group",layout,entries:[
        {binding:0,resource:this.inputTextures[0].createView()},
        {binding:1,resource:this.inputTextures[1].createView()},
        {binding:2,resource:this.inputTextures[2].createView()},
        {binding:3,resource:sampler},
        {binding:4,resource:this._fold.originTexture.createView()},
        {binding:5,resource:this._fold.targetTexture.createView()}]});
      this._pipeline=this.device.createComputePipeline({label:this.name+": depth overlay pipeline",layout:this.device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module,entryPoint:"computeMain"}});
    } else {
      const module=this.device.createShaderModule({label:this.name+": depthToSpace Module",code:DEPTH_WGSL});
      const entries=[0,1,2].map(i=>({binding:i,visibility:GPUShaderStage.COMPUTE,texture:{}}));
      entries.push({binding:3,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:"rgba16float"}});
      const layout=this.device.createBindGroupLayout({label:this.name+"depth to space bind group layout",entries});
      this._bindGroup=this.device.createBindGroup({label:this.name+": bind group",layout,entries:[
        {binding:0,resource:this.inputTextures[0].createView()},
        {binding:1,resource:this.inputTextures[1].createView()},
        {binding:2,resource:this.inputTextures[2].createView()},
        {binding:3,resource:this.outputTexture.createView()}]});
      this._pipeline=this.device.createComputePipeline({label:this.name+": depth to space pipeline",layout:this.device.createPipelineLayout({bindGroupLayouts:[layout]}),compute:{module
,entryPoint:"computeMain"}});
    }
  }
  updateParam(){throw new Error("Method not implemented.");}
  pass(encoder){
    if(this._foldedIntoConv){
      if(this._foldedIntoConv._lastEncoder!==encoder)this._foldedIntoConv.pass(encoder);
      return;
    }
    if(this._lastEncoder===encoder)return;
    this._lastEncoder=encoder;
    this._build();
    encodeCompute(encoder,this._pipeline,this._bindGroup,this.outputTexture.width,this.outputTexture.height);
  }
  getOutputTexture(){return this.outputTexture;}
  destroy(){try{this.outputTexture.destroy();}catch(e){void 0;}}
}
e.DepthToSpace=DepthToSpace;}`
  .replace('__DEPTH_WGSL__', JSON.stringify(DEPTH_WGSL_LINES.join('\n')))
  .replace('__DEPTH_OVERLAY_WGSL__', JSON.stringify(DEPTH_OVERLAY_WGSL_LINES.join('\n')));

const VERTEX_WGSL_LINES = [
  'struct VertexOutput {',
  '  @builtin(position) Position : vec4<f32>,',
  '  @location(0) fragUV : vec2<f32>,',
  '}',
  '@vertex',
  'fn vert_main(@builtin(vertex_index) VertexIndex : u32) -> VertexOutput {',
  '  const pos = array(',
  '    vec2( 1.0,  1.0),',
  '    vec2( 1.0, -1.0),',
  '    vec2(-1.0, -1.0),',
  '    vec2( 1.0,  1.0),',
  '    vec2(-1.0, -1.0),',
  '    vec2(-1.0,  1.0),',
  '  );',
  '  const uv = array(',
  '    vec2(1.0, 0.0),',
  '    vec2(1.0, 1.0),',
  '    vec2(0.0, 1.0),',
  '    vec2(1.0, 0.0),',
  '    vec2(0.0, 1.0),',
  '    vec2(0.0, 0.0),',
  '  );',
  '  var output : VertexOutput;',
  '  output.Position = vec4(pos[VertexIndex], 0.0, 1.0);',
  '  output.fragUV = uv[VertexIndex];',
  '  return output;',
  '}',
];

const FRAGMENT_WGSL_LINES = [
  '@group(0) @binding(0) var mySampler: sampler;',
  '@group(0) @binding(1) var tex_diff: texture_2d<f32>;',
  '@group(0) @binding(2) var tex_origin: texture_2d<f32>;',
  '@fragment',
  'fn main(@location(0) fragUV: vec2<f32>) -> @location(0) vec4<f32> {',
  '    let color_bilinear: vec4f = textureSample(tex_origin, mySampler, fragUV);',
  '    let color_addon: vec4f = textureSample(tex_diff, mySampler, fragUV);',
  '    return clamp(color_bilinear + color_addon, vec4<f32>(0., 0., 0., 0.), vec4<f32>(1., 1., 1., 1.));',
  '}',
];

export const OVERLAY_MODULE = String.raw`(r,e)=>{Object.defineProperty(e,"__esModule",{value:!0});
function coreState(){const key=Symbol.for("aniwebscale.core.v1");let s=globalThis[key];if(!s){s={byDevice:new WeakMap(),producerByTexture:new WeakMap()};globalThis[key]=s;}return s;}
const VERTEX_WGSL = __VERTEX_WGSL__;
const FRAGMENT_WGSL = __FRAGMENT_WGSL__;
class Overlay{
  constructor(options){
    const device=options.device,inputTextures=options.inputTextures,outputTextureSize=options.outputTextureSize,name=options.name||"overlay";
    const fragmentWGSL=options.fragmentWGSL===undefined?FRAGMENT_WGSL:options.fragmentWGSL;
    if(fragmentWGSL===undefined||fragmentWGSL===null)throw new Error(name+": shader not defined.");
    this._device=device;this._inputTextures=[...inputTextures];this._name=name;this._fragmentWGSL=fragmentWGSL;
    this._folded=false;this._producer=null;this._pipeline=null;this._bindGroup=null;
    this.outputTexture=device.createTexture({label:name+": output texture",size:[outputTextureSize[0],outputTextureSize[1],1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.STORAGE_BINDING});
    if(options.fragmentWGSL===undefined&&inputTextures.length===2){
      const state=coreState();
      for(const texture of inputTextures){
        const entry=state.producerByTexture.get(texture);
        if(!entry||entry.instance._pipeline)continue;
        if(entry.kind==="depth"){
          const origin=inputTextures.find(candidate=>candidate!==texture);
          if(origin&&texture.width===outputTextureSize[0]&&texture.height===outputTextureSize[1]&&origin.width*2===texture.width&&origin.height*2===texture.height){
            entry.instance._fold={originTexture:origin,targetTexture:this.outputTexture,overlay:this};
            this._folded=true;
            this._producer=entry.instance;
          }
          break;
        }
        if(entry.kind==="conv"&&entry.instance.outputTexture.width===outputTextureSize[0]&&entry.instance.outputTexture.height===outputTextureSize[1]){
          const origin=inputTextures.find(candidate=>candidate!==texture);
          if(origin&&origin.width===outputTextureSize[0]&&origin.height===outputTextureSize[1]&&(entry.instance.inputTextures.length<16||entry.instance.inputTextures.includes(origin))){
            entry.instance._fold={originTexture:origin,targetTexture:this.outputTexture,overlay:this};
            this._folded=true;
            this._producer=entry.instance;
          }
          break;
        }
      }
    }
  }
  _build(){
    if(this._pipeline)return;
    const vertexModule=this._device.createShaderModule({label:this._name+": vertex module",code:VERTEX_WGSL});
    const fragmentModule=this._device.createShaderModule({label:this._name+": fragment module",code:this._fragmentWGSL});
    const entries=[{binding:0,visibility:GPUShaderStage.FRAGMENT,sampler:{}}];
    this._inputTextures.forEach((texture,i)=>{entries.push({binding:i+1,visibility:GPUShaderStage.FRAGMENT,texture:{}});});
    const layout=this._device.createBindGroupLayout({label:this._name+": bind group layout",entries});
    const sampler=this._device.createSampler({magFilter:"linear",minFilter:"linear"});
    const bindEntries=[{binding:0,resource:sampler}];
    this._inputTextures.forEach((texture,i)=>{bindEntries.push({binding:i+1,resource:texture.createView()});});
    this._bindGroup=this._device.createBindGroup({label:this._name+": bind group",layout,entries:bindEntries});
    this._outputView=this.outputTexture.createView();
    this._pipeline=this._device.createRenderPipeline({label:this._name+": pipeline",layout:this._device.createPipelineLayout({bindGroupLayouts:[layout]}),vertex:{module:vertexModule,entryPoint:"vert_main"},fragment:{module:fragmentModule,entryPoint:"main",targets:[{format:"rgba16float"}]},primitive:{topology:"triangle-list"}});
  }
  updateParam(){throw new Error(this.constructor.name+" has no param");}
  pass(encoder){
    if(this._folded){
      if(this._producer&&this._producer._lastEncoder!==encoder)this._producer.pass(encoder);
      if(this._folded)return;
    }
    this._build();
    coreState().shaderPolicy?.flushCompute(encoder);
    const pass=encoder.beginRenderPass({colorAttachments:[{view:this._outputView,clearValue:{r:0,g:0,b:0,a:1},loadOp:"clear",storeOp:"store"}]});
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0,this._bindGroup);
    pass.draw(6);
    pass.end();
  }
  getOutputTexture(){return this.outputTexture;}
  destroy(){try{this.outputTexture.destroy();}catch(e){void 0;}}
}
e.Overlay=Overlay;}`
  .replace('__VERTEX_WGSL__', JSON.stringify(VERTEX_WGSL_LINES.join('\n')))
  .replace('__FRAGMENT_WGSL__', JSON.stringify(FRAGMENT_WGSL_LINES.join('\n')));
