const path = require('path');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const ExtensionManifestPlugin = require('webpack-extension-manifest-plugin');
const WebExtensionPlugin = require('webpack-target-webextension');
const { Compilation, DefinePlugin, WebpackError, sources } = require('webpack');
const { toWebpackAliases } = require('./scripts/webpack-aliases.cjs');

class RemoveUnsafeGlobalFallbackPlugin {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('RemoveUnsafeGlobalFallbackPlugin', compilation => {
      compilation.hooks.processAssets.tap(
        {
          name: 'RemoveUnsafeGlobalFallbackPlugin',
          stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_TRANSFER,
        },
        assets => {
          for (const [filename, asset] of Object.entries(assets)) {
            if (!filename.endsWith('.js') && !filename.endsWith('.mjs')) continue;
            const original = asset.source().toString();
            const patched = original.replace(
              /(?<![\w.])(?:new\s+)?Function\(\s*(['"])return this\1\s*\)\(\)/g,
              'globalThis',
            );
            if (/Function\(\s*(['"])return this\1\s*\)/.test(patched)) {
              compilation.errors.push(new WebpackError(
                `RemoveUnsafeGlobalFallbackPlugin: ${filename} still contains the unsafe `
                + 'new Function("return this") global fallback after replacement. Refusing to emit.',
              ));
            }
            if (patched !== original) {
              compilation.updateAsset(filename, new sources.RawSource(patched));
            }
          }
        },
      );
    });
  }
}

module.exports = (env, argv) => {
  const isDevelopment = argv.mode === 'development';
  const targetBrowser = process.env.TARGET_BROWSER || 'chrome';
  const isE2EBuild = process.env.ANIME4K_E2E === '1';

  const manifest = structuredClone(require('./manifest.json'));
  const extensionIdentities = require('./native/extension-identities.json');
  const modelCopyPatterns = [
    'SOURCE_REVISION.json',
    'realesrgan-wgsl-weights.bin',
  ].map(file => ({ from: `models/realesrgan/${file}`, to: `models/realesrgan/${file}` }));

  if (isE2EBuild) {
    delete manifest.optional_host_permissions;
    manifest.host_permissions = ['http://*/*', 'https://*/*'];
    manifest.content_scripts = [
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['fullscreen-bridge.js'],
        run_at: 'document_start',
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
        world: 'MAIN',
      },
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['content.js'],
        run_at: 'document_idle',
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
      },
    ];
  }

  if (targetBrowser === 'firefox') {
    delete manifest.key;
    delete manifest.background.service_worker;
    manifest.background.scripts = ['background.js'];
    manifest.browser_specific_settings = {
      gecko: {
        id: extensionIdentities.firefoxExtensionId,
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['none']
        }
      },
      gecko_android: {
        strict_min_version: '142.0',
      },
    };
  }


  return {
    entry: {
      'fullscreen-bridge': './src/page/fullscreen-bridge.ts',
      popup: './src/ui/popup/popup.ts',
      options: './src/ui/options/options.ts',
      onboarding: './src/ui/onboarding/onboarding.ts',
      grant: './src/ui/grant/grant.ts',
      content: './src/content.ts',
      background: './src/background.ts',
    },
    output: {
      filename: '[name].js',
      chunkFilename: 'chunks/[name].js',
      path: path.resolve(__dirname, 'dist-' + targetBrowser),
      globalObject: 'globalThis',
      environment: { globalThis: true },
      clean: true,
    },
    module: {
      rules: [
        {
          test: /\.ts$/,
          use: '@aniwebscale/ts-loader',
          exclude: /node_modules/,
        },
        {
          test: /\.css$/,
          use: [
            MiniCssExtractPlugin.loader,
            'css-loader'
          ],
        },
        {
          test: /\.woff2$/,
          type: 'asset/resource',
          generator: { filename: 'fonts/[name][ext]' },
        },
      ],
    },
    resolve: {
      extensions: ['.ts', '.js'],
      alias: toWebpackAliases(),
      conditionNames: ['webpack', 'browser', 'import', 'default'],
    },
    optimization: {
      splitChunks: {
        cacheGroups: {
          anime4kCommon: {
            test: /anime4k-webgpu[\\/]common\.js$/,
            name: 'anime4k-common',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kQualityM: {
            test: /anime4k-webgpu[\\/]quality-m\.js$/,
            name: 'anime4k-quality-m',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kQualityMCnn: {
            test: /anime4k-webgpu[\\/]quality-m-cnn\.js$/,
            name: 'anime4k-quality-m-cnn',
            chunks: 'async',
            enforce: true,
            priority: 41,
          },
          anime4kQualityMSoft: {
            test: /anime4k-webgpu[\\/]quality-m-soft\.js$/,
            name: 'anime4k-quality-m-soft',
            chunks: 'async',
            enforce: true,
            priority: 41,
          },
          anime4kQualityMX2: {
            test: /anime4k-webgpu[\\/]quality-m-x2\.js$/,
            name: 'anime4k-quality-m-x2',
            chunks: 'async',
            enforce: true,
            priority: 41,
          },
          anime4kCnnVl: {
            test: /anime4k-webgpu[\\/]cnn-vl\.js$/,
            name: 'anime4k-cnn-vl',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kCnnSoftVl: {
            test: /anime4k-webgpu[\\/]cnn-soft-vl\.js$/,
            name: 'anime4k-cnn-soft-vl',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kCnnx2Vl: {
            test: /anime4k-webgpu[\\/]cnnx2-vl\.js$/,
            name: 'anime4k-cnnx2-vl',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kDenoiseCnnx2Vl: {
            test: /anime4k-webgpu[\\/]denoise-cnnx2-vl\.js$/,
            name: 'anime4k-denoise-cnnx2-vl',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kCnnUl: {
            test: /anime4k-webgpu[\\/]cnn-ul\.js$/,
            name: 'anime4k-cnn-ul',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kCnnx2Ul: {
            test: /anime4k-webgpu[\\/]cnnx2-ul\.js$/,
            name: 'anime4k-cnnx2-ul',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kModels: {
            test: /anime4k-models[\\/][^\\/]+\.js$/,
            name: (module) => {
              const base = module.resource.split(/[\\/]/).pop().replace(/\.js$/, '');
              return `model-${base}`;
            },
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
        },
      },
    },
    plugins: [
      new DefinePlugin({
        __ANIME4K_E2E__: JSON.stringify(isE2EBuild),
      }),
      new CopyWebpackPlugin({
        patterns: [
          { from: '*.png', context: 'public/icons', to: 'icons', globOptions: { ignore: ['**/icon400.png'] } },
          { from: '*.webp', context: 'public/preview', to: 'preview' },
          { from: 'src/ui/fonts/OFL.txt', to: 'fonts' },
          { from: 'public/_locales', to: '_locales' },
          ...modelCopyPatterns,
          { from: 'src/ui/*/*.html', to: '[name][ext]' },
        ],
      }),
      new MiniCssExtractPlugin({
        filename: '[name].css',
      }),
      new ExtensionManifestPlugin({
        config: {
          base: manifest,
        },
        pkgJsonProps: [
          'version'
        ]
      }),
      new WebExtensionPlugin({
        background: {
          classicLoader: false,
        },
        weakRuntimeCheck: true,
      }),
      new RemoveUnsafeGlobalFallbackPlugin(),
    ].filter(Boolean),
    devtool: isDevelopment ? 'inline-source-map' : false,
    performance: {
      maxAssetSize: 750 * 1024,
      maxEntrypointSize: 750 * 1024,
    },
    watch: isDevelopment,
  };
};
