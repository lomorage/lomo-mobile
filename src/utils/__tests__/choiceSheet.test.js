import { needsChoiceSheet, splitChoices } from '../choiceSheet';

const cancel = { text: 'Cancel', style: 'cancel' };
const deleteButtons = [
    cancel,
    { text: 'Delete from Backup', style: 'destructive' },
    { text: 'Delete from Device', style: 'destructive' },
    { text: 'Delete from Both', style: 'destructive' },
];

describe('needsChoiceSheet', () => {
    it('sends four buttons on Android to the sheet (the native dialog would drop the fourth)', () => {
        expect(needsChoiceSheet('android', deleteButtons)).toBe(true);
    });

    it('keeps the native alert when it can show every button', () => {
        expect(needsChoiceSheet('android', deleteButtons.slice(0, 3))).toBe(false);
        expect(needsChoiceSheet('ios', deleteButtons)).toBe(false);
        expect(needsChoiceSheet('android', undefined)).toBe(false);
    });
});

describe('splitChoices', () => {
    it('keeps every action in order and moves cancel last', () => {
        const { actions, cancel: c } = splitChoices(deleteButtons);
        expect(actions.map((b) => b.text)).toEqual(['Delete from Backup', 'Delete from Device', 'Delete from Both']);
        expect(c).toBe(cancel);
    });

    it('works without a cancel button', () => {
        expect(splitChoices([{ text: 'OK' }])).toEqual({ actions: [{ text: 'OK' }], cancel: null });
    });
});
