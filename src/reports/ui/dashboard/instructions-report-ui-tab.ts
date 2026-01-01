import type { ReportDataContract } from '../../report-data-contract';
import {
    buildReportUiTabMetadata,
    defineReportUiTabContract
} from './report-ui-tab-contract';

export type InstructionsReportUiTabStatus = 'empty' | 'present';

export const INSTRUCTIONS_REPORT_UI_TAB_CONTRACT = defineReportUiTabContract({
    id: 'instructions',
    label: {
        key: 'instructionsTab',
        fallback: 'Instructions'
    },
    status: (data: ReportDataContract['instructions_tab']): InstructionsReportUiTabStatus => (
        data.entries.length > 0 ? 'present' : 'empty'
    )
});

export function buildInstructionsReportUiTabMetadata(
    data: ReportDataContract['instructions_tab']
) {
    return buildReportUiTabMetadata(INSTRUCTIONS_REPORT_UI_TAB_CONTRACT, data);
}
