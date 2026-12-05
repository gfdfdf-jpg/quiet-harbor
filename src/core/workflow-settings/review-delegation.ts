import { createWorkflowSettingRegistry, type WorkflowSettingManifestEntry } from '../workflow-setting-manifest';

const entry: WorkflowSettingManifestEntry<'boolean'> = {
    id: 'review-delegation-no-delegate',
    key: 'review_delegation.no_delegate',
    owner: { kind: 'workflow', section: 'review-delegation' },
    value_type: 'boolean',
    exposure: 'operator-visible',
    default_value: false,
    validate: (value): value is boolean => typeof value === 'boolean',
    cli: { flag: '--review-delegation-no-delegate' },
    ui: {
        group: 'review-execution-policy',
        label: 'Disable reviewer delegation',
        description: 'When on, mandatory reviewer delegation is unavailable and task and review gates fail closed instead of running reviews.',
        control: 'checkbox',
        options: [
            { value: 'true', label: 'On', description: 'Reviewer delegation is off; gates that need a review stop.' },
            { value: 'false', label: 'Off', description: 'Mandatory reviews are delegated to reviewer agents.' }
        ]
    },
    materialize: value => [{ path: 'review_delegation.no_delegate', value }]
};

export const REVIEW_DELEGATION_SETTING_REGISTRY = createWorkflowSettingRegistry([entry]);
