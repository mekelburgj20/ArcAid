/** Heard by `ViewerAuthProvider`; `detail` is the token the server refused. */
export const PLAYER_REFUSED_EVENT = 'arcaid_player_refused';

/**
 * Pass every answer to a signed-in player's read through this. A 401 for a token
 * this browser still counts as good (the account was deleted on another device,
 * D24) makes the page check its login, and sign out when there is none any more.
 */
export function noteRefusal(res: Response, token: string | null): Response {
  if (res.status === 401 && token) {
    window.dispatchEvent(new CustomEvent(PLAYER_REFUSED_EVENT, { detail: token }));
  }
  return res;
}
