export const SHADOW_KINGS_TAG = 'Ѕᴋ↝';

const TAG_REQUEST_PATTERN = /^!?tag$/iu;

/**
 * Match only an explicit, standalone tag request. Ordinary sentences that
 * happen to contain the word "tag" must not trigger the branded response.
 */
export function isTagRequest(content) {
  return TAG_REQUEST_PATTERN.test(String(content ?? '').trim());
}
