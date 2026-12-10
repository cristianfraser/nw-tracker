import { describe, expect, it } from "vitest";
import { isIdentityLoginUrl, isPrivateAppLoginUrl, isPrivateAppUrl, landingPageReady, LoginBouncedError, retryLoginVia } from "./login.js";
import { TEXT } from "./routes.js";

describe("isPrivateAppUrl", () => {
  it("is a private-app hash route", () => {
    expect(isPrivateAppUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/Saldos_TC/main/bill")).toBe(true);
  });

  it("is neither the public homepage nor the login frame", () => {
    expect(isPrivateAppUrl("https://banco.santander.cl/")).toBe(false);
    expect(isPrivateAppUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login-frame/ing/0010")).toBe(false);
  });
});

describe("landingPageReady", () => {
  it("needs a private route AND a product-summary call newer than the baseline", () => {
    expect(landingPageReady({ loggedIn: true, productSummaryCalls: 1, baselineCount: 0 })).toBe(true);
  });

  it("is not ready while the landing page has not asked for the product summary yet", () => {
    expect(landingPageReady({ loggedIn: true, productSummaryCalls: 0, baselineCount: 0 })).toBe(false);
  });

  it("does not count a call from an earlier landing (a re-login mid-run)", () => {
    expect(landingPageReady({ loggedIn: true, productSummaryCalls: 1, baselineCount: 1 })).toBe(false);
    expect(landingPageReady({ loggedIn: true, productSummaryCalls: 2, baselineCount: 1 })).toBe(true);
  });

  it("is not ready off the private app even with the call on record", () => {
    expect(landingPageReady({ loggedIn: false, productSummaryCalls: 1, baselineCount: 0 })).toBe(false);
  });
});

describe("isIdentityLoginUrl", () => {
  it("is the bank's two-step login page, whatever it redirects to", () => {
    expect(isIdentityLoginUrl("https://mibanco.santander.cl/stc/login?redirect=%2FUI.Web.HB%2FPrivate_new%2Fframe%2F%23%2Ffalse")).toBe(true);
  });

  it("is neither the homepage, the panel's frame nor a private route", () => {
    expect(isIdentityLoginUrl("https://banco.santander.cl/personas")).toBe(false);
    expect(isIdentityLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login-frame/ing/0010")).toBe(false);
    expect(isIdentityLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/Saldos_TC/main/bill")).toBe(false);
  });
});

describe("isPrivateAppLoginUrl", () => {
  it("is the private app's own login page, where a turned-away two-step login lands", () => {
    expect(isPrivateAppLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login?returnUrl=%2Fprivate%2Fmain")).toBe(true);
    expect(isPrivateAppLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login")).toBe(true);
  });

  it("is not the panel's iframe document, the two-step page or a private route", () => {
    expect(isPrivateAppLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/public/login-frame/ing/0010")).toBe(false);
    expect(isPrivateAppLoginUrl("https://mibanco.santander.cl/stc/login?redirect=%2FUI.Web.HB%2FPrivate_new%2Fframe%2F%23%2Ffalse")).toBe(false);
    expect(isPrivateAppLoginUrl("https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/#/private/main")).toBe(false);
  });
});

describe("retryLoginVia", () => {
  it("retries through the homepage only when the two-step page bounced", () => {
    expect(retryLoginVia(new LoginBouncedError("two_step", "bounced"))).toBe("homepage");
    expect(retryLoginVia(new LoginBouncedError("panel", "bounced"))).toBe("direct");
    expect(retryLoginVia(new LoginBouncedError("saved_session", "bounced"))).toBe("direct");
  });
});

describe("login rejection wordings", () => {
  it("latches a wrong clave in both the panel's and the two-step page's words", () => {
    for (const text of [
      "Alguno de los datos ingresados es incorrecto. Por favor, revisa tu RUT y Clave Digital",
      "Alguno de los datos es incorrecto, revisa tu RUT y Clave Digital e inténtalo nuevamente.",
    ]) {
      expect(TEXT.loginRejected.test(text)).toBe(true);
      expect(TEXT.loginCredentialsRejected.test(text)).toBe(true);
    }
  });

  it("does not latch the bank's own failure", () => {
    const text = "Ocurrió un error al ingresar a tu banco en línea";
    expect(TEXT.loginRejected.test(text)).toBe(true);
    expect(TEXT.loginCredentialsRejected.test(text)).toBe(false);
  });
});
