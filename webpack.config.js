const path = require('path');
const { CleanWebpackPlugin } = require('clean-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const ExtensionManifestPlugin = require('webpack-extension-manifest-plugin');
const WebExtensionPlugin = require('webpack-target-webextension');
const { Compilation, DefinePlugin, WebpackError, sources } = require('webpack');
const { toWebpackAliases } = require('./scripts/webpack-aliases.cjs');

class RemoveUnsafeGlobalFallbackPlugin {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('RemoveUnsafeGlobalFallbackPlugin', compilation => {
      let replacements = 0;
      let ortChunkPresent = false;
      compilation.hooks.processAssets.tap(
        {
          name: 'RemoveUnsafeGlobalFallbackPlugin',
          stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_TRANSFER,
        },
        assets => {
          for (const [filename, asset] of Object.entries(assets)) {
            if (/(^|[\\/])ort\.js$/.test(filename)) ortChunkPresent = true;
            if (!filename.endsWith('.js')) continue;
            const original = asset.source().toString();
            const matches = original.match(/(?<![\w.])(?:new\s+)?Function\(\s*(['"])return this\1\s*\)\(\)/g);
            if (matches) replacements += matches.length;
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
          if (ortChunkPresent && replacements === 0) {
            compilation.warnings.push(new WebpackError(
              'RemoveUnsafeGlobalFallbackPlugin: onnxruntime chunk present but no unsafe global fallback '
              + 'was replaced (0 replacements); the pattern is currently absent from the bundled output.',
            ));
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
        data_collection_permissions: {
          required: ['authenticationInfo', 'personallyIdentifyingInfo']
        }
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
      background: './src/background.ts'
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
          use: 'ts-loader',
          exclude: /node_modules/,
        },
        {
          test: /\.css$/,
          use: [
            MiniCssExtractPlugin.loader,
            'css-loader'
          ],
        },
      ],
    },
    resolve: {
      extensions: ['.ts', '.js'],
      alias: toWebpackAliases(),
      conditionNames: ['onnxruntime-web-use-extern-wasm', 'webpack', 'browser', 'import', 'default'],
    },
    optimization: {
      splitChunks: {
        cacheGroups: {
          ort: {
            test: /onnxruntime-web[\\/]/,
            name: 'ort',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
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
          anime4kQualityVl: {
            test: /anime4k-webgpu[\\/]quality-vl\.js$/,
            name: 'anime4k-quality-vl',
            chunks: 'async',
            enforce: true,
            priority: 40,
          },
          anime4kQualityUl: {
            test: /anime4k-webgpu[\\/]quality-ul\.js$/,
            name: 'anime4k-quality-ul',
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
      new CleanWebpackPlugin(),
      new CopyWebpackPlugin({
        patterns: [
          { from: '*.png', context: 'public/icons', to: 'icons' },
          { from: 'public/_locales', to: '_locales' },
          {
            from: 'node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs',
            to: 'ort/ort.webgpu.min.mjs',
          },
          {
            from: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs',
            to: 'ort/ort-wasm-simd-threaded.jsep.mjs',
          },
          {
            from: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm',
            to: 'ort/ort-wasm-simd-threaded.jsep.wasm',
          },
          {
            from: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm',
            to: 'ort/ort-wasm-simd-threaded.asyncify.wasm',
          },
          {
            from: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs',
            to: 'ort/ort-wasm-simd-threaded.asyncify.mjs',
          },
          { from: 'src/worker/*.js', to: 'chunks/[name][ext]' },
          { from: 'wasm/pixels.wasm', to: 'chunks/pixels.wasm', noErrorOnMissing: true },
          { from: 'models', to: 'models', globOptions: { ignore: ['**/*.fp16.onnx'] } },
          { from: 'models/realesrgan/*.fp16.onnx', to: 'models/realesrgan/[name][ext]', noErrorOnMissing: true },
        ],
      }),
      new HtmlWebpackPlugin({
        filename: 'popup.html',
        template: './src/ui/popup/popup.html',
        chunks: ['popup'],
      }),
      new HtmlWebpackPlugin({
        filename: 'options.html',
        template: './src/ui/options/options.html',
        chunks: ['options'],
      }),
      new HtmlWebpackPlugin({
        filename: 'onboarding.html',
        template: './src/ui/onboarding/onboarding.html',
        chunks: ['onboarding'],
      }),
      new HtmlWebpackPlugin({
        filename: 'grant.html',
        template: './src/ui/grant/grant.html',
        chunks: ['grant'],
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
