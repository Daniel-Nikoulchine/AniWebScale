const path = require('path');
const { GENERATED_ALIASES } = require('../../scripts/webpack-aliases.cjs');

module.exports = {
  mode: 'production',
  entry: path.resolve(__dirname, 'webgpu-entry.ts'),
  output: {
    filename: 'webgpu-golden.js',
    path: path.resolve(__dirname, '../../.tmp/shader-golden/webgpu'),
    clean: true,
  },
  module: {
    rules: [{
      test: /\.ts$/,
      use: {
        loader: '@aniwebscale/ts-loader',
        options: { transpileOnly: true },
      },
      exclude: /node_modules/,
    }],
  },
  resolve: {
    extensions: ['.ts', '.js'],
    alias: {
      ...Object.fromEntries(Object.entries(GENERATED_ALIASES).map(([key, value]) => [`${key}$`, value])),
    },
  },
  optimization: { minimize: false },
  devtool: false,
};
