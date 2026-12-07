const path = require('node:path');

const root = path.resolve(__dirname, '..');
const generated = (...segments) => path.resolve(root, '.generated', ...segments);

const ANIME4K_ALIASES = {
  'anime4k-webgpu/core': generated('anime4k-webgpu', 'core.js'),
  'anime4k-webgpu/common': generated('anime4k-webgpu', 'common.js'),
  'anime4k-webgpu/quality-m': generated('anime4k-webgpu', 'quality-m.js'),
  'anime4k-webgpu/quality-vl': generated('anime4k-webgpu', 'quality-vl.js'),
  'anime4k-webgpu/quality-ul': generated('anime4k-webgpu', 'quality-ul.js'),
};

const ANIME4K_MODEL_ALIASES = {
  'anime4k-model/cnn-soft-ul': generated('anime4k-models', 'cnn-soft-ul.js'),
  'anime4k-model/denoise-cnn-x2-m': generated('anime4k-models', 'denoise-cnn-x2-m.js'),
  'anime4k-model/denoise-cnn-x2-ul': generated('anime4k-models', 'denoise-cnn-x2-ul.js'),
};

const GENERATED_ALIASES = { ...ANIME4K_ALIASES, ...ANIME4K_MODEL_ALIASES };

function toWebpackAliases(aliases = GENERATED_ALIASES) {
  return Object.fromEntries(Object.entries(aliases).map(([key, value]) => [`${key}$`, value]));
}

module.exports = { ANIME4K_ALIASES, ANIME4K_MODEL_ALIASES, GENERATED_ALIASES, toWebpackAliases };
