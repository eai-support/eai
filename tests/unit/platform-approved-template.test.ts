import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * Issues2025#3574: `eai create` scaffolds from the bundled app template, and AdminAPI
 * rejects any managed deploy whose template commit is not the environment's approved pin.
 *
 * Reviewed pins come from Infra2025 `config/app-config/{env}-{region}.json`
 * (`ADMIN_EAI_GENERATED_APP_TEMPLATE_RUNTIME_COMMIT_SHA` / `EAI_GENERATED_APP_TEMPLATE_RUNTIME_VERSION`).
 * CI checks a reviewed record. Update it after verifying the rollout in the hosted regions.
 * A staged PR can record partial approval. Publication requires all hosted regions.
 */
interface ApprovedTemplate {
  version: string;
  commit: string;
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(root, path), 'utf8')) as T;
const bundled = readJson<{ appTemplate: ApprovedTemplate }>('resources/linked-sources.json').appTemplate;
const expectation = readJson<{
  schema: string;
  source: { repository: string; ref: string; files: string[]; keys: string[] };
  bundledTemplateEnvironments: string[];
  environments: Record<string, ApprovedTemplate>;
}>('.eai/platform-approved-app-template.json');

const HOSTED_REGIONS = ['test-ae', 'test-cc', 'test-swc', 'prod-ae', 'prod-cc', 'prod-swc'];
const INFRA_SOT_FILES = HOSTED_REGIONS.map(name => `config/app-config/${name}.json`);
const { unapprovedTemplateRegions } = createRequire(import.meta.url)('../../scripts/verify-platform-approved-template.cjs') as {
  unapprovedTemplateRegions: (template: ApprovedTemplate, record: typeof expectation) => string[];
};
const releaseEvidence: typeof expectation = {
  ...expectation,
  environments: Object.fromEntries(HOSTED_REGIONS.map(region => [region, bundled])),
  bundledTemplateEnvironments: [...HOSTED_REGIONS],
};

describe('bundled app template matches the platform-approved pin', () => {
  test('the expectation covers the hosted TEST and PROD regions', () => {
    expect(expectation.schema).toBe('eai.platform_approved_app_template.v1');
    expect(expectation.source.repository).toBe('enterpriseaigroup/Infra2025');
    expect(expectation.source.ref).toMatch(/^[a-f0-9]{40}$/);
    expect([...expectation.source.files].sort()).toEqual([...INFRA_SOT_FILES].sort());
    expect(Object.keys(expectation.environments).sort()).toEqual([...HOSTED_REGIONS].sort());
  });

  test('staged approvals name each verified hosted region once', () => {
    const approved = expectation.bundledTemplateEnvironments;
    expect(HOSTED_REGIONS).toEqual(expect.arrayContaining(approved));
    expect(new Set(approved).size).toBe(approved.length);
  });

  test.each(Object.entries(expectation.environments))('%s retains its exact compatibility with the bundled template', (environment, approved) => {
    expect(approved.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(approved.version).toMatch(/^v\d+\.\d+\.\d+$/);
    const bundledMatches = bundled.version === approved.version && bundled.commit === approved.commit;
    expect(
      bundledMatches,
      'The approved regions must match the bundled template version and commit.',
    ).toBe(expectation.bundledTemplateEnvironments.includes(environment));
  });
});

describe('template approval before CLI publication', () => {
  test('accepts approvals from all hosted TEST and PROD regions', () => {
    expect(unapprovedTemplateRegions(bundled, releaseEvidence)).toEqual([]);
  });

  test.each([
    { label: 'TEST', active: 'test-swc', retired: 'test-gwc' },
    { label: 'PROD', active: 'prod-swc', retired: 'prod-gwc' },
  ])('requires Sweden $label approval even when retired Germany $label is recorded', ({ active, retired }) => {
    const candidate = {
      ...releaseEvidence,
      environments: { ...releaseEvidence.environments, [retired]: bundled },
      bundledTemplateEnvironments: HOSTED_REGIONS.map(region => region === active ? retired : region),
    };
    expect(unapprovedTemplateRegions(bundled, candidate)).toEqual([active]);
  });

  test.each(HOSTED_REGIONS)('requires verified approval in %s', region => {
    const candidate = {
      ...releaseEvidence,
      bundledTemplateEnvironments: HOSTED_REGIONS.filter(approved => approved !== region),
    };
    expect(unapprovedTemplateRegions(bundled, candidate)).toEqual([region]);
  });

  test.each([
    { version: 'v0.0.1', commit: bundled.commit },
    { version: bundled.version, commit: '0'.repeat(40) },
  ])('requires the exact bundled version and commit in each region (%j)', pin => {
    const candidate = {
      ...releaseEvidence,
      environments: { ...releaseEvidence.environments, 'prod-swc': pin },
    };
    expect(unapprovedTemplateRegions(bundled, candidate)).toEqual(['prod-swc']);
  });
});
