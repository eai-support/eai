import type { ErrorGuidance } from './types.js';

export const billingGuidance = [
  {
    code: 'E257',
    reasonCode: 'no_subscription',
    title: 'The workspace has no active subscription for this billing action.',
    category: 'capability',
    severity: 'error',
    appliesTo: ['billing'],
    publicSafe: true,
    why: [
      'A billing action such as updating, reducing, or cancelling a subscription needs an active subscription recorded for the workspace, and none was found.',
      'The workspace may never have subscribed, or its subscription may already have ended.',
      'The CLI cannot create or change a subscription, so retrying the same request does not change the result.',
    ],
    evidenceToCheck: [
      'Active workspace in eai whoami.',
      'The billing action that was attempted.',
      'Request ID, if the server returned one.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the signed-in user and active workspace.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'Ask a workspace admin to confirm the workspace subscription status',
        purpose: 'Billing is managed outside the CLI; a workspace admin can confirm whether a subscription exists.',
        mutates: false,
      },
    ],
    retry: {
      allowed: false,
      stopWhen: ['The code is NO_SUBSCRIPTION. Retrying does not create a subscription.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['The workspace should have an active subscription but the platform reports none.'],
      include: ['active workspace slug', 'billing action attempted', 'request ID if present'],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'NO_SUBSCRIPTION',
      },
      {
        messageIncludes: ['NO_SUBSCRIPTION', 'has no active Stripe subscription'],
      },
    ],
  },
  {
    code: 'E258',
    reasonCode: 'workspace_plan_billing_unavailable',
    title: 'Workspace billing could not be verified, so the plan was not changed.',
    category: 'external_service',
    severity: 'error',
    appliesTo: ['billing'],
    publicSafe: true,
    why: [
      'Before changing a workspace plan the platform confirms the workspace billing records with the billing provider.',
      'That confirmation failed or returned data that did not match, so the platform stopped and left the plan unchanged.',
      'The failure can be transient, so one or two bounded retries are reasonable.',
    ],
    evidenceToCheck: [
      'HTTP status 503 and the code WORKSPACE_PLAN_BILLING_UNAVAILABLE.',
      'Whether the same code repeats after a short wait.',
      'Request ID, if the server returned one.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the active workspace and profile are still correct.',
        mutates: false,
      },
    ],
    fixes: [],
    retry: {
      allowed: true,
      maxAttempts: 2,
      backoffSeconds: [30, 60],
      stopWhen: ['WORKSPACE_PLAN_BILLING_UNAVAILABLE repeats after bounded retry.'],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['The billing check keeps failing for the same workspace.'],
      include: ['request ID', 'HTTP status', 'CLI version', 'active workspace slug', 'plan action attempted'],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'WORKSPACE_PLAN_BILLING_UNAVAILABLE',
      },
      {
        messageIncludes: [
          'WORKSPACE_PLAN_BILLING_UNAVAILABLE',
          'billing could not be checked',
          'billing could not be confirmed',
        ],
      },
    ],
  },
  {
    code: 'E259',
    reasonCode: 'credits_exhausted',
    title: 'This workspace has run out of credits.',
    category: 'capability',
    severity: 'error',
    appliesTo: ['billing'],
    publicSafe: true,
    why: [
      'AI features, document processing and storage use credits. The workspace, or the workspace that pays for it, has none left, so the platform refused this request.',
      'Nothing was changed by the refused request.',
      'Retrying does not help until credits are added or the plan is upgraded.',
    ],
    evidenceToCheck: [
      'HTTP status 402 and the code CREDITS_EXHAUSTED.',
      'Active workspace in eai whoami.',
      'Request ID, if the server returned one.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the signed-in user and the workspace that ran out of credits.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'Ask a workspace admin to top up credits or upgrade the plan in the Admin Portal',
        purpose: 'Credits and plans are managed in the Admin Portal, not the CLI. Free Experiment workspaces also receive new credits each month.',
        mutates: false,
      },
    ],
    retry: {
      allowed: false,
      stopWhen: ['The code is CREDITS_EXHAUSTED. Retry only after credits are added or the plan is upgraded.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['The workspace should have credits left but the platform reports none.'],
      include: ['active workspace slug', 'command that was refused', 'request ID if present'],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        status: 402,
        serverCode: 'CREDITS_EXHAUSTED',
      },
      {
        messageIncludes: ['CREDITS_EXHAUSTED', 'run out of credits'],
      },
    ],
  },
] satisfies ErrorGuidance[];
