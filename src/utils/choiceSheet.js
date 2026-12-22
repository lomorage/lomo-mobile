// Android's native alert has three button slots (neutral, negative, positive) and drops any
// further buttons without a warning. Lists longer than that go to ChoiceSheet instead.
export const ANDROID_ALERT_MAX_BUTTONS = 3;

export function needsChoiceSheet(platformOS, buttons) {
    return platformOS === 'android' && (buttons || []).length > ANDROID_ALERT_MAX_BUTTONS;
}

// The sheet lists the actions in order and puts the cancel button last, apart from them.
export function splitChoices(buttons) {
    const list = buttons || [];
    return {
        actions: list.filter((b) => b.style !== 'cancel'),
        cancel: list.find((b) => b.style === 'cancel') || null,
    };
}
