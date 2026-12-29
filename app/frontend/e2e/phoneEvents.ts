import type {APIRequestContext, Page} from "./fixtures";
import type {PhoneChange, PhoneVersion} from "../../contracts/phone";

/** Let synthetic projection changes arrive over the browser's real EventSource listener. */
export async function phoneEvents(page: Page, request: APIRequestContext | PhoneVersion) {
  const {streamId, revision} = "get" in request ? await (await request.get("/api/phone")).json() as PhoneVersion : request;
  const version = {streamId, revision};
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      readonly inject = (event: Event) => {
        const data = JSON.stringify((event as CustomEvent).detail);
        this.dispatchEvent(new MessageEvent("message", {data}));
      };
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (new URL(this.url).pathname === "/api/phone/events") {
          window.addEventListener("fixture:phone", this.inject);
        }
      }
      close() {
        window.removeEventListener("fixture:phone", this.inject);
        super.close();
      }
    };
  });
  return {
    version,
    async changed(kind: PhoneChange["kind"]) {
      version.revision++;
      await page.evaluate(detail => {
        window.dispatchEvent(new CustomEvent("fixture:phone", {detail}));
      }, {...version, kind});
    },
  };
}
