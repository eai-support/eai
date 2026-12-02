const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const HOSTED_REGIONS = ['test-ae', 'test-cc', 'test-swc', 'prod-ae', 'prod-cc', 'prod-gwc'];
const APPROVAL_RECORD = '.eai/platform-approved-app-template.json';

function unapprovedTemplateRegions(template, evidence) {
  const { version, commit } = template ?? {};
  if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version) ||
      typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('The bundled app template needs an exact release version and Git commit.');
  }
  const approvals = evidence?.bundledTemplateEnvironments;
  if (evidence?.schema !== 'eai.platform_approved_app_template.v1' || !Array.isArray(approvals)) {
    throw new Error('The platform-approved template record needs a list of verified regions.');
  }

  return HOSTED_REGIONS.filter(region => {
    const pin = evidence.environments?.[region];
    return !approvals.includes(region) || pin?.version !== version || pin?.commit !== commit;
  });
}

if (require.main === module) {
  try {
    const readJson = file => JSON.parse(readFileSync(resolve(__dirname, '..', file), 'utf8'));
    const { appTemplate } = readJson('resources/linked-sources.json');
    const pending = unapprovedTemplateRegions(appTemplate, readJson(APPROVAL_RECORD));
    if (pending.length) {
      throw new Error(`Template ${appTemplate.version} (${appTemplate.commit}) still needs verified approval in ${pending.join(', ')}. Update ${APPROVAL_RECORD} after verifying the rollout.`);
    }
    console.log(`Template ${appTemplate.version} (${appTemplate.commit}) is approved in all TEST and PROD regions.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { unapprovedTemplateRegions };
