import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { REPLICA_PRESETS } from './replicaPresets';

// Native-file transcription by Simon; this is a read-only provenance check,
// NOT an extractor/generator or a retry of the denied inline write command.
const pinnedXrd =
  '3223222da27ce70864117f59253d7bdaa7d0dd3be20f049725b0bf742df19f29';
async function inputs() {
  const raw = await fs.readFile(
    path.join(__dirname, 'fixtures/application.xrd.yaml'),
    'utf8',
  );
  const xrd = parse(raw);
  const version = xrd.spec.versions.find(
    (value: { name: string }) => value.name === 'v1alpha1',
  );
  const snapshot = JSON.parse(
    await fs.readFile(path.join(__dirname, 'schema.generated.json'), 'utf8'),
  );
  return {
    raw,
    actual: version.schema.openAPIV3Schema.properties.spec,
    snapshot,
  };
}

describe('publisher pinned business-schema provenance', () => {
  it('matches the complete pinned Catalog sizing table for every size', async () => {
    const raw = await fs.readFile(
      path.join(__dirname, 'fixtures/catalog-pipeline.yaml'),
      'utf8',
    );
    expect(createHash('sha256').update(raw).digest('hex')).toBe(
      '7902c7a2cf5658248676fe07867df9238adb81e7929adfdcb22c310b303c8b41',
    );
    for (const size of ['S', 'M', 'L'] as const) {
      const rows = [
        ...raw.matchAll(
          new RegExp(`^\\s*${size} = \\{[^\\n]*?replicas = (\\d+)\\}`, 'gm'),
        ),
      ];
      expect(rows).toHaveLength(1);
      expect(REPLICA_PRESETS[size]).toBe(Number(rows[0][1]));
    }
  });
  it('pins the exact Catalog static downstream source and Service suffix contract', async () => {
    const raw = await fs.readFile(
      path.join(__dirname, 'fixtures/catalog-pipeline.yaml'),
      'utf8',
    );
    expect(createHash('sha256').update(raw).digest('hex')).toBe(
      '7902c7a2cf5658248676fe07867df9238adb81e7929adfdcb22c310b303c8b41',
    );
    expect(raw).toContain('metadata.name = "${svc.name}-svc"');
    expect(raw).toContain('metadata.name = svc.name');
    expect(raw).toContain('ciWorkflowJobs = {"build-${svc.name}"');
  });
  it('pins the exact original Core XRD bytes', async () => {
    const { raw } = await inputs();
    expect(createHash('sha256').update(raw).digest('hex')).toBe(pinnedXrd);
  });

  it('matches every spec-schema field, including descriptions and defaults', async () => {
    const { actual, snapshot } = await inputs();
    expect(snapshot).toEqual(actual);
  });

  it.each(['port', 'image', 'replicas'])(
    'detects changed %s semantics in the copied schema',
    async field => {
      const { actual, snapshot } = await inputs();
      if (field === 'port') {
        snapshot.properties.services.items.properties.port.minimum = 0;
      } else if (field === 'image') {
        snapshot.properties.services.items.anyOf[1].properties.image.pattern =
          '.*';
      } else {
        snapshot.properties.services.items.properties.replicas.default = 3;
      }
      expect(() => assert.deepStrictEqual(snapshot, actual)).toThrow(
        assert.AssertionError,
      );
    },
  );
});
