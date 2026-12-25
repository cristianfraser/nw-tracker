/**
 * Public site, where every login starts (`STC_LOGIN_URL` is the fallback, for a homepage that shows
 * no login button). The panel's login frame is designed to be EMBEDDED, and loading it top-level
 * makes the auth call fail with 403 (the origin the token endpoint sees is wrong).
 */
export const HOME_URL = "https://banco.santander.cl";

/**
 * The bank's two-step login page, opened directly (it is a top-level page, no iframe). The redirect
 * is the one the homepage's login button sends, so a login lands where the homepage path's does.
 */
export const STC_LOGIN_URL = "https://mibanco.santander.cl/stc/login?redirect=%2FUI.Web.HB%2FPrivate_new%2Fframe%2F%23%2Ffalse";

/** Angular home-banking SPA the login redirects to. Everything below the base is hash routing. */
export const APP_BASE = "https://mibanco.santander.cl/UI.Web.HB/Private_new/frame/";

/**
 * The hosts a login touches: the public homepage and the private-app host, which also serves the
 * `#login-frame` document. Both must answer before Chrome is worth launching (`waitForHosts`).
 */
export const LOGIN_HOSTS = [new URL(HOME_URL).host, new URL(APP_BASE).host] as const;

export const ROUTE = {
  login: "/public/login-frame/ing/0010",
  /** Credit card, current (unbilled) period — "no facturado". */
  cardUnbilled: "/private/Saldos_TC/main/bill",
  /** Credit card, billed periods — carries "Pagar hasta" + "Ver estado de cuenta". */
  cardBilled: "/private/Saldos_TC/main/billed",
  /** Cuenta corriente movements — carries "Descargar últimos movimientos" + "Ir a cartolas". */
  checkingMovements: "/private/saldos/main/movimientos",
  /** Issued cartolas by month, of the accounts in its carousel. */
  cartolas: "/private/saldos/main/cartolas",
  /** Term deposits open and to be collected; it has no view of the ones paid out. */
  termDeposits: "/private/depositoPlazo/main/home/depositos",
  /** The bank's tax certificates by income year, on the investments tab. */
  taxCertificates: "/private/certificados_tributarios/main/certificado/periodo/inversion",
} as const;

/** API endpoints (basenames under `api-dsk.santander.cl/perdsk/…`). */
export const ENDPOINT = {
  cardMovements: "consultaUltimosMovimientos",
  cardStatement: "estadoCuentaNacional",
  /** Every product with its balances, requested by the landing page once per login. */
  productSummary: "cruceProductosOnline",
  /** Whether one account had a cartola issued in one month. */
  cartolaHistory: "ultCartolaHistorica",
  /** The documents of every product the bank still holds for one month. */
  recentDocuments: "DocRecientes",
  /** One document's bytes. */
  documentFile: "buzonVirtual",
  /** A year's tax certificates of one tab (`openbanking.santander.cl/loan/document/v2/<rut>/<year>/<tab>/certificates`). */
  taxCertificates: "certificates",
} as const;

export const SELECTOR = {
  /**
   * Opens the login panel on the public homepage; the frame is created lazily by this click.
   *
   * The homepage ships in at least two markup variants — one uses `a.btn-ingresar`
   * (aria "Abrir panel de ingreso"), the other generic button classes with aria "Ingresar al sitio
   * privado" (both observed 2026-08-05, same URL, minutes apart). Match on either.
   */
  openLoginPanel: 'a.btn-ingresar, a[aria-label*="sitio privado" i], a[aria-label*="panel de ingreso" i]',
  /** Dismisses the fraud-warning banner that can overlay the header. */
  closeNotice: 'a.btn-close[aria-label="Cerrar aviso"]',
  /**
   * Close button of a marketing modal (`div.modal-overlay[role="dialog"]`) the homepage sometimes
   * opens on load — «Santander Arena», first seen 2026-09-05. Its overlay covers the whole page and
   * swallows the click on the login button until it is closed. Only a dialog's own close control is
   * matched, never an arbitrary button, so a real login prompt can't be dismissed by mistake.
   */
  closeModal: '[role="dialog"] button[aria-label="Cerrar modal"], [role="dialog"] button.modal-close',
  /**
   * The login panel the homepage button opens (`div.login-santander`, around the iframe). Its subtree
   * covers the homepage, so a click on the button behind it is intercepted for the whole timeout
   * (2026-12-16: the first click opened the panel late and the retry clicked behind it for 45 s).
   */
  loginPanel: "div.login-santander",
  /** The embedded login frame. Fields live inside it, not in the top-level document. */
  loginFrame: "#login-frame",
  loginRut: "#rut",
  loginPass: "#pass",
  loginSubmit: 'button[type="submit"]',
  /**
   * The bank's two-step login page (`/stc/login`, first served 2026-12-08 in place of the panel's
   * iframe, rolled out gradually): a top-level React page, no iframe, no <form>. Step one asks for the
   * RUT (`#user`, labelled «Ingresa tu RUT») under a «Continuar» button; step two («Ingresa tu Clave
   * Digital») asks for the clave under «Ingresar». Strings from the bank's own LOGIN_WEB translation
   * file (`mb_mc_login_username_*`, `mb_mc_login_password_*`).
   */
  identityRut: "#user",
  identityPass: 'input[type="password"]',
  swiperNext: ".swiper-button-next",
  swiperActiveSlide: ".swiper-slide-active",
  swiperDisabled: "swiper-button-disabled",
  swiperSlide: ".swiper-slide",
  swiperBullet: ".swiper-pagination-bullet",
  /** The cartolas view's month search: a calendar of years, then of months, that applies on the choice. */
  cartolaDateSearch: "#btn-buscar-fecha",
  calendarCell: "button.mat-calendar-body-cell",
  calendarCellDisabled: "mat-calendar-body-disabled",
  /** The tax certificates view: its year, «2024 (año tributario 2025)», and a card per certificate. */
  taxYearSelect: "mat-select",
  selectOption: "mat-option",
  certificateCard: ".product-container",
  certificateDownload: ".download-icon",
} as const;

/** Text triggers, matched case-insensitively so accents/casing changes don't break the run. */
export const TEXT = {
  downloadCheckingMovements: /descargar\s+últimos\s+movimientos/i,
  /** The chosen month's cartola. The cuenta corriente has an Excel beside it, the other accounts only this. */
  downloadPdf: /descargar\s+pdf/i,
  /** What the tax certificates view shows when the bank's service did not answer. */
  retryCertificates: /^\s*reintentar\s*$/i,
  viewStatement: /ver\s+estado\s+de\s+cuenta/i,
  payBy: /pagar\s+hasta:?\s*(\d{2})\/(\d{2})\/(\d{4})/i,
  /** Currency tabs above the movements table — USD only loads once "Dólares" is clicked. */
  currencyClp: /^\s*pesos\s*$/i,
  currencyUsd: /^\s*dólares\s*$/i,
  /**
   * The «¿Necesitas más tiempo?» inactivity prompt's keep button. Its sibling is «Cerrar sesión»,
   * which must never be matched — hence the full phrase, not a bare «sesión».
   */
  keepSession: /mantener\s+sesi[oó]n/i,
  /**
   * The toast the login panel shows over the form when the bank rejects the login. Two wordings so
   * far: «Ocurrió un error al ingresar a tu banco en línea…» (2026-09-11, the bank's side — a manual
   * login showed the same) and «Alguno de los datos ingresados es incorrecto. Por favor, revisa tu RUT
   * y Clave Digital…» (2026-09-14, wrong credentials). The toast lives in the top-level page next to
   * the `#login-frame` iframe, not inside it. The window never leaves the public site either way.
   */
  loginRejected: /ocurri[oó] un error al ingresar|alguno de los datos (ingresados )?es incorrecto/i,
  /**
   * The wording that means the stored clave is wrong — the one that latches further logins off. The
   * two-step page says «Alguno de los datos es incorrecto, revisa tu RUT y Clave Digital…».
   */
  loginCredentialsRejected: /alguno de los datos (ingresados )?es incorrecto/i,
  /** The two-step page's step-one button («Continuar»). Full phrase: «Continuar con la verificación» is its loading label. */
  identityContinue: /^\s*continuar\s*$/i,
  /** The two-step page's step-two button («Ingresar»), not «Ingresar con Biometrics» and the like. */
  identitySubmit: /^\s*ingresar\s*$/i,
  /**
   * A confirmation the two-step page can ask for after the clave (a push to the bank's app, an SMS or
   * e-mail code: «Por favor, confirma que eres tú», «Notificación lista para pulsar!», «Introduzca su
   * código»): `confirmedByPerson` in `login.ts`. The bank's own copy; none has been seen on a real login.
   */
  identityChallenge: /confirma que eres t[uú]|notificaci[oó]n (lista para pulsar|enviada)|introduzca su c[oó]digo|c[oó]digo de verificaci[oó]n/i,
  /**
   * The card the login panel renders in place of the `#login-frame` iframe when the frame's document
   * (served by the private-app host) fails to load: «No fue posible ingresar a tu banco en línea.
   * Comprueba tu conexión a internet e inténtalo nuevamente.» over a «Volver a intentar» button.
   * First seen 2026-09-25, 40 s after a wake from hibernation. Top-level page, like the toast.
   */
  loginPanelConnectionError: /no fue posible ingresar a tu banco en l[ií]nea/i,
  /** The connection-error card's retry button. Full phrase: nothing else on the page may match. */
  loginPanelRetry: /^\s*volver a intentar\s*$/i,
} as const;
