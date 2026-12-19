'use strict';

// Exercise the advertised schema in the production backend bundle, not the checkout.
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadConfigSchema } = require('@backstage/config-loader');

async function main() {
  const bundle = path.resolve('packages/backend/dist/bundle.tar.gz');
  const root = mkdtempSync(path.join(tmpdir(), 'portal-schema-'));
  execFileSync('tar', ['-xzf', bundle, '-C', root]);
  process.chdir(root);
  const schema = await loadConfigSchema({
    dependencies: [],
    packagePaths: [path.join(root, 'packages/app/package.json')],
  });
  const entries = schema.serialize().schemas;
  if (!entries.some(entry => entry.packageName === 'app')) {
    throw new Error('Production app config schema was not collected');
  }
  console.log('Production bundle app config schema loaded');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
