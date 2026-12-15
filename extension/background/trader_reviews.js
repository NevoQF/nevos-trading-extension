// Full only: trader reviews on Roblox profiles. Reviews live on our server, which learns who you are from
// Roblox's own sign-in page.
const reviews_api_url = "https://nevos-extension.com/api/reviews";
const reviews_redirect_url = "https://nevos-extension.com/reviews-signed-in";
const reviews_authorize_url = "https://apis.roblox.com/oauth/v1/authorize";
const reviews_session_key = "trader_reviews_session";
const reviews_login_key = "trader_reviews_login";
const reviews_login_timeout_ms = 10 * 60 * 1000;
const reviews_off_retry_ms = 60 * 60 * 1000;

// The sign-in in progress. It is also kept in session storage, because the browser can stop this worker while
// someone is still on Roblox's page. undefined: not read back yet.
let reviews_login;
const reviews_login_area = chrome.storage.session || chrome.storage.local;
let reviews_off_until = 0;

// The saved sign-in, but only while Roblox is signed in to the same account.
async function reviews_session(me) {
  let saved = await get_local_value(reviews_session_key);
  return saved?.token && saved.user?.id && saved.user.id === me?.id ? saved : null;
}

async function reviews_request(path, token, body) {
  let response = null;
  try {
    response = await fetch_with_timeout(
      reviews_api_url + path,
      {
        method: body ? "POST" : "GET",
        headers: nte_api_headers({
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        }),
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      15000,
    );
  } catch {
    return { ok: false, error: "Couldn't reach the review server. Try again in a moment." };
  }
  let data = await response.json().catch(() => null);
  if (response.ok && data?.ok) return data;
  if (response.status === 401 && token) await chrome.storage.local.remove(reviews_session_key);
  return {
    ok: false,
    signed_out: response.status === 401,
    error: String(data?.error || `Something went wrong (error ${response.status}).`).slice(0, 200),
  };
}

async function reviews_get(user_id) {
  if (Date.now() < reviews_off_until) return { ok: true, enabled: false };
  let me = await get_authenticated_user_cached().catch(() => null);
  let session = await reviews_session(me);
  let data = await reviews_request(`?user_id=${user_id}`, session?.token);
  if (data.ok && !data.enabled) reviews_off_until = Date.now() + reviews_off_retry_ms;
  return { ...data, viewer_id: me?.id || 0 };
}

async function reviews_write(action, body) {
  let me = await get_authenticated_user_cached().catch(() => null);
  let session = await reviews_session(me);
  if (!session) return { ok: false, signed_out: true, error: "Sign in with Roblox first." };
  return { ...(await reviews_request(`/${action}`, session.token, body)), viewer_id: me.id };
}

function reviews_random() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function reviews_current_login() {
  if (reviews_login === undefined) {
    let saved = await reviews_login_area.get(reviews_login_key).catch(() => ({}));
    if (reviews_login === undefined) reviews_login = saved?.[reviews_login_key] || null;
  }
  if (reviews_login && Date.now() > reviews_login.expires) await reviews_stop_login("Sign-in took too long. Try again.");
  return reviews_login;
}

// Forgets the sign-in in progress. With an error (even ""), the profile tab that started it is told it ended.
async function reviews_stop_login(error) {
  let login = reviews_login;
  reviews_login = null;
  await reviews_login_area.remove(reviews_login_key).catch(() => {});
  if (login && error !== undefined) reviews_tell(login.from, { ok: false, error });
  return login;
}

function reviews_tell(tab_id, result) {
  Promise.resolve(chrome.tabs.sendMessage(tab_id, { type: "nte_reviews_login", ...result })).catch(() => {});
}

// Opens Roblox's sign-in page and waits for that one tab to land on our page. The code in its address only
// works together with `verifier`, which never leaves this extension except to our server.
async function reviews_start_login(client_id, from_tab) {
  if (!/^\d{1,30}$/.test(String(client_id)) || !from_tab?.id) return { ok: false, error: "Reload the page and try again." };
  await reviews_current_login();
  let old = await reviews_stop_login("");
  if (old?.tab) chrome.tabs.remove(old.tab).catch(() => {});
  let login = {
    state: reviews_random(),
    verifier: reviews_random(),
    from: from_tab.id,
    tab: 0,
    expires: Date.now() + reviews_login_timeout_ms,
  };
  let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(login.verifier));
  let challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  let url = new URL(reviews_authorize_url);
  url.search = new URLSearchParams({
    client_id,
    redirect_uri: reviews_redirect_url,
    scope: "openid profile",
    // Always show Roblox's account and consent pages, so people see exactly what they're allowing (Roblox rejects "consent" alone).
    prompt: "select_account consent",
    response_type: "code",
    state: login.state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  let tab = await chrome.tabs.create({ url: url.href, index: (from_tab.index ?? 0) + 1 });
  login.tab = tab.id;
  reviews_login = login;
  await reviews_login_area.set({ [reviews_login_key]: login });
  // Only fires if the worker stays awake; otherwise the next tab event notices the expiry.
  setTimeout(() => reviews_login === login && void reviews_stop_login("Sign-in took too long. Try again."), reviews_login_timeout_ms);
  return { ok: true };
}

async function reviews_tab_closed(tab_id) {
  if (reviews_login === null) return;
  let login = await reviews_current_login();
  if (login && tab_id === login.tab) await reviews_stop_login("");
}

async function reviews_watch_tab(tab_id, change) {
  if (!change.url || reviews_login === null) return;
  let login = await reviews_current_login();
  if (!login || tab_id !== login.tab) return;
  let url = null;
  try {
    url = new URL(change.url);
  } catch {
    return;
  }
  if (url.origin + url.pathname !== reviews_redirect_url || url.searchParams.get("state") !== login.state) return;
  if (reviews_login !== login) return;
  await reviews_stop_login();
  await reviews_finish_login(login, url.searchParams.get("code"), tab_id);
}

async function reviews_finish_login(login, code, tab_id) {
  let result = code
    ? await reviews_request("/login", "", { code, verifier: login.verifier })
    : { ok: false, error: "Sign-in was cancelled." };
  if (result.ok) {
    let me = await get_authenticated_user_cached().catch(() => null);
    if (me?.id === result.user.id) {
      await chrome.storage.local.set({ [reviews_session_key]: { token: result.token, user: result.user } });
    } else {
      await reviews_request("/logout", result.token, {});
      result = {
        ok: false,
        error: me?.id
          ? `You signed in as ${result.user.name}, but this Roblox tab uses another account.`
          : "Couldn't check which account this Roblox tab uses. Reload it and try again.",
      };
    }
  }
  await chrome.tabs.update(login.from, { active: true }).catch(() => {});
  await chrome.tabs.remove(tab_id).catch(() => {});
  reviews_tell(login.from, { ok: result.ok, error: result.error || "" });
}

// Registered when the worker starts so a sign-in tab can wake it up again.
chrome.tabs.onUpdated.addListener((tab_id, change) => void reviews_watch_tab(tab_id, change));
chrome.tabs.onRemoved.addListener((tab_id) => void reviews_tab_closed(tab_id));

// Ends the review sign-in on our server and forgets it here, even if the server can't be reached.
async function reviews_logout(user_id) {
  let saved = await get_local_value(reviews_session_key);
  if (saved?.token) await reviews_request("/logout", saved.token, {}).catch(() => null);
  await chrome.storage.local.remove(reviews_session_key);
  return reviews_get(user_id);
}

// Outfit sign-in, while Roblox limits the sign-in app to 10 people. The key that lets this browser finish the
// check stays in the worker; the page only gets the code to name the outfit with.
const reviews_outfit_key = "trader_reviews_outfit";

async function reviews_outfit_start() {
  let me = await get_authenticated_user_cached().catch(() => null);
  if (!me?.id) return { ok: false, error: "Log in to Roblox first." };
  let answer = await reviews_request("/outfit_start", "", { user_id: me.id });
  if (!answer.ok) return answer;
  await reviews_login_area.set({ [reviews_outfit_key]: { user_id: me.id, key: answer.key } });
  return { ok: true, code: String(answer.code || "") };
}

async function reviews_outfit_check() {
  let me = await get_authenticated_user_cached().catch(() => null);
  let saved = (await reviews_login_area.get(reviews_outfit_key))?.[reviews_outfit_key];
  if (!me?.id || !saved?.key || saved.user_id !== me.id) return { ok: false, error: "Start again." };
  let answer = await reviews_request("/outfit_check", "", { user_id: me.id, key: saved.key });
  if (!answer.ok) return answer;
  await reviews_login_area.remove(reviews_outfit_key);
  if (answer.user?.id !== me.id) return { ok: false, error: "Roblox didn't say who you are. Try again." };
  await chrome.storage.local.set({ [reviews_session_key]: { token: answer.token, user: answer.user } });
  return { ok: true };
}

// Only Roblox's image server is trusted for avatars.
const reviews_avatar_re = /^https:\/\/[a-z0-9-]+\.rbxcdn\.com\//;

// Current display names, usernames and headshots of review authors, read from Roblox's public APIs.
async function reviews_people(raw_ids) {
  let ids = [...new Set(raw_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
  let people = {};
  if (!ids.length) return { ok: true, people };
  let [users, heads] = await Promise.all([
    resolve_trade_history_users(ids).catch(() => ({})),
    fetch_with_timeout(
      `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${ids.join(",")}&size=75x75&format=Png&isCircular=true`,
      { credentials: "omit" },
      10000,
    )
      .then((response) => response.json())
      .catch(() => null),
  ]);
  for (let id of ids) {
    people[id] = { name: String(users?.[id]?.name || ""), display_name: String(users?.[id]?.display_name || ""), avatar: "" };
  }
  for (let row of heads?.data || []) {
    let url = String(row?.imageUrl || "");
    if (people[row?.targetId] && reviews_avatar_re.test(url)) people[row.targetId].avatar = url;
  }
  return { ok: true, people };
}

function reviews_handle_message(message, sender, respond) {
  if (message?.type !== "nte_reviews") return false;
  let user_id = Number(message.user_id);
  let id = Number(message.id);
  let run = {
    get: () => reviews_get(user_id),
    login: () => reviews_start_login(message.client_id, sender.tab),
    save: () => reviews_write("save", { user_id, text: message.text }),
    people: () => reviews_people(Array.isArray(message.ids) ? message.ids : []),
    delete: () => reviews_write("delete", { id }),
    report: () => reviews_write("report", { id }),
    logout: () => reviews_logout(user_id),
    outfit_start: () => reviews_outfit_start(),
    outfit_check: () => reviews_outfit_check(),
  }[message.action];
  if (!run) return false;
  run().then(respond, () => respond({ ok: false, error: "Something went wrong. Try again." }));
  return true;
}
