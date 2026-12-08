// Facts projected from the official Codex catalog, pinned to this commit:
// https://github.com/openai/codex/blob/95335361c31fb9ce11512b7b05145613b2588627/codex-rs/models-manager/models.json
// Only visible API-supported IDs and the audited DSH/pi-ai intersection.
// This is not an account-entitlement list or a live inference check.
const common = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_EFFORT_ROWS = [
  ['gpt-6.2-sol', common], ['gpt-6.2-astra', common], ['gpt-6-astra', common],
  ['gpt-6.1-sol', common], ['gpt-6.1-terra', common], ['gpt-6-sol', common], ['gpt-6-luna', common],
  ['gpt-5.6-sol', common], ['gpt-5.6-terra', common], ['gpt-5.6-luna', common],
  ['gpt-5.5', ['low', 'medium', 'high', 'xhigh']],
];
