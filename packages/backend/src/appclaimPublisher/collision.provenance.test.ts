import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import coverage from './fixtures/collision-coverage.json';

// Provenance checks, not a production adapter or producer renderer.
describe('S3 pinned collision coverage provenance', () => {
  it('binds the coverage ledger to the exact retained Catalog and XRD', async () => {
    for (const [file, hash] of [
      ['catalog-pipeline.yaml', coverage.catalogSha256],
      ['application.xrd.yaml', coverage.xrdSha256],
    ]) {
      const bytes = await fs.readFile(path.join(__dirname, 'fixtures', file));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(hash);
    }
    const xrd = parse(
      await fs.readFile(
        path.join(__dirname, 'fixtures/application.xrd.yaml'),
        'utf8',
      ),
    );
    expect(xrd.spec.group).toBe('platform.digiorg.io');
    expect(xrd.spec.names).toMatchObject({
      kind: 'Application',
      plural: 'applications',
    });
    expect(xrd.spec.claimNames).toMatchObject({
      kind: 'AppClaim',
      plural: 'appclaims',
    });
    expect(coverage.status).toBe('S3-local-partial-not-production-P5');
  });
  it('retains the producer naming anchors for conditional and orphaned resources', async () => {
    const raw = await fs.readFile(
      path.join(__dirname, 'fixtures/catalog-pipeline.yaml'),
      'utf8',
    );
    for (const anchor of [
      '"${appName}-${slug}"',
      'metadata.name = "${appName}-db"',
      'metadata.name = "${svc.name}-svc"',
      'metadata.name = "${svc.name}-ingress"',
      '"/apps/${appName}/${svc.name}(/|$)(.*)"',
      '"${appName}-messaging-${idx}"',
      'durableName = "${streamName}-consumer"',
      '"${harborRegistry}/${appName}/${svc.name}"',
      'ciWorkflowJobs = {"build-${svc.name}"',
      '"${appName}-ss-${sourceScaffoldIdentity}"',
      'digiorg:gitea:DigiOrg:${appName}',
      'dashboardUid = "app-dev-${appName}"',
    ])
      expect(raw).toContain(anchor);
    expect(new Set(coverage.scopeRows.map(row => row.scope)).size).toBe(
      coverage.scopeRows.length,
    );
    expect(coverage.unverified).toContain(
      'actual adapter schemas/API versions and alias projection',
    );
  });
  it('keeps the gate independent of mutable generated file paths and network adapters', async () => {
    const source = await fs.readFile(
      path.join(__dirname, 'conflicts.ts'),
      'utf8',
    );
    expect(source).toContain('parse(change.bytes)');
    expect(source).not.toContain('change.filePath');
    expect(source).not.toMatch(/from ['"](?:node:)?fs/);
    expect(source).not.toContain('fetch(');
  });
});
