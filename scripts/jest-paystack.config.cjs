const base = require('../package.json').jest;
module.exports = {
  ...base,
  rootDir: require('path').resolve(__dirname, '../src'),
  transform: { '^.+\\.(t|j)s$': ['ts-jest', { tsconfig: { ...require('typescript').readConfigFile('tsconfig.json', require('typescript').sys.readFile).config.compilerOptions, isolatedModules: true } }] },
};
