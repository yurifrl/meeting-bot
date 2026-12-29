// These functions run in the isolated tab. Recheck the origin at submission
// because the page can navigate between inspection and input.
export function loginPage() {
  if (window !== top) return "blocked";
  if (location.origin === "https://myaccount.google.com") return "signed-in";
  if (location.origin !== "https://accounts.google.com") return "blocked";
  const visible = (selector) =>
    document.querySelector(selector)?.getClientRects().length;
  if (visible('[aria-invalid="true"]') || visible('iframe[src*="recaptcha"]'))
    return "blocked";
  if (visible("input[type=password]") && visible("#passwordNext"))
    return "password";
  if (visible("#identifierId") && visible("#identifierNext")) return "email";
  return "waiting";
}

export function submitField(stage, value) {
  if (window !== top || location.origin !== "https://accounts.google.com")
    return false;
  const password = stage === "password";
  const input = document.querySelector(
    password ? "input[type=password]" : "#identifierId",
  );
  const next = document.querySelector(
    password ? "#passwordNext" : "#identifierNext",
  );
  if (
    !input?.getClientRects().length ||
    !next?.getClientRects().length ||
    input.disabled ||
    next.disabled
  )
    return false;
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  (next.querySelector("button") || next).click();
  return true;
}

export async function login(s, browser, evaluate, email, password) {
  s.state = "Signing in to Google";
  const launch = [
    "--init-script",
    process.cwd() + "/meet/capture.js",
    "open",
    "https://accounts.google.com/ServiceLogin?hl=en&continue=https%3A%2F%2Fmyaccount.google.com%2F",
  ];
  if (process.env.BROWSER_HEADED === "1") launch.unshift("--headed");
  await browser(...launch);
  const deadline = Date.now() + 60000;
  let expected = "email";
  let failures = 0;
  while (!s.stopped && Date.now() < deadline) {
    // Google can navigate while inspecting the form. Never replay a field
    // submission whose result is uncertain.
    let stage;
    try {
      stage = await evaluate(`(${loginPage})()`);
      failures = 0;
    } catch (error) {
      if (++failures >= 3) throw error;
      await Bun.sleep(500);
      continue;
    }
    if (stage === "blocked") break;
    if (stage === "signed-in") return expected === "signed-in";
    if (stage === expected) {
      const value = stage === "email" ? email : password;
      if (
        !(await evaluate(
          `(${submitField})(${JSON.stringify(stage)},${JSON.stringify(value)})`,
        ))
      )
        break;
      expected = stage === "email" ? "password" : "signed-in";
    }
    await Bun.sleep(500);
  }
  return false;
}
