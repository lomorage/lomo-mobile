import { statusMeta, worstStatus, formatMB, diskSummary } from '../DiskHealthService';

jest.mock('../AuthService', () => ({
    __esModule: true,
    default: { getServerUrl: () => null, getToken: () => null },
}));

const t = (key, vars) => (vars ? key.replace('{{1}}', vars[1]) : key);

describe('disk health helpers', () => {
    it('maps statuses to colors and labels', () => {
        expect(statusMeta('good').labelKey).toBe('Healthy');
        expect(statusMeta('critical').color).toBe('#EF4444');
        expect(statusMeta('bogus').labelKey).toBe('Unknown');
    });

    it('picks the worst status', () => {
        expect(worstStatus([{ status: 'good' }, { status: 'warning' }])).toBe('warning');
        expect(worstStatus([{ status: 'warning' }, { status: 'critical' }])).toBe('critical');
        expect(worstStatus([])).toBe('unknown');
    });

    it('formats sizes for humans', () => {
        expect(formatMB(348 * 1024)).toBe('348 GB');
        expect(formatMB(1900 * 1024)).toBe('1.9 TB');
        expect(formatMB(512)).toBe('512 MB');
    });

    it('summarizes an old disk in plain language', () => {
        const s = diskSummary(
            { powerOnYears: 7.7, reasons: ['old_disk'] },
            t,
        );
        expect(s).toContain('7.7 years');
        expect(s).toContain('getting old');
        expect(s.split('\n')[0]).toBe('In use for about 7.7 years');
    });

    it('has no empty line when the age is unknown', () => {
        expect(diskSummary({ reasons: ['healthy'] }, t)).toBe('No problems found.');
    });

    it('falls back to server summary for unknown reasons', () => {
        expect(diskSummary({ reasons: ['future_reason'], summary: 'Server says hi.' }, t))
            .toBe('Server says hi.');
    });
});
