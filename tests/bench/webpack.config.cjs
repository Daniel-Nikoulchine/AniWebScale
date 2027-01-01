const path = require('path');
const { GENERATED_ALIASES } = require('../../scripts/webpack-aliases.cjs');

module.exports = {
  mode: 'production',
  entry: path.resolve(__dirname, 'webgpu-bench.ts'),
  output: {
    filename: 'bench.js',
    path: path.resolve(__dirname, '../../.tmp/anime4k-bench'),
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
