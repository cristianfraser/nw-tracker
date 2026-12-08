import type { TFunction } from "i18next";
import { formatDayMonthShortLabel, formatYearMonthLabel } from "./formatDateLabel";
import type { CalendarEventDetail } from "./types";

/** An event's detail as its line reads it (the facturación month, the cuota, the declared text, a partial salary). */
export function calendarEventDetailText(t: TFunction, detail: CalendarEventDetail, date: string, dateTo: string): string | null {
  switch (detail.kind) {
    case "billing_month":
      return t("dashboard.ccUpcoming.billingMonthHint", { month: formatYearMonthLabel(detail.month) });
    case "bill_month":
      return formatYearMonthLabel(detail.month);
    case "cuota":
      return detail.count == null
        ? t("dashboard.ccUpcoming.cuota", { n: detail.n })
        : t("dashboard.ccUpcoming.cuotaOf", { n: detail.n, count: detail.count });
    case "text":
      return detail.text;
    case "pay_day":
      return t("calendar.payDay");
    case "cuotas_only":
      return t("calendar.cuotasOnly", { month: formatYearMonthLabel(detail.month) });
    case "salary":
      return detail.days_paid != null && detail.days_paid < 30 ? t("calendar.salaryPartial", { days: detail.days_paid }) : null;
    case "arrival":
      return t("calendar.arrivalFrom", { label: detail.from_label });
    case "promotion":
      return t(`calendar.issuers.${detail.issuer}`);
    case "delivery":
      // What is in it, then a range's last day, the day it moved from (delivered: the day it was expected) and where it stands.
      return [
        detail.label,
        // Nobody stated a day yet: it stands on today until one does.
        !detail.dated ? t("calendar.delivery.noDate") : null,
        dateTo !== date ? t("calendar.delivery.until", { date: formatDayMonthShortLabel(dateTo) }) : null,
        detail.previous_date
          ? t(detail.status === "delivered" ? "calendar.delivery.expected" : "calendar.delivery.was", {
              date: formatDayMonthShortLabel(detail.previous_date),
            })
          : null,
        detail.status === "in_transit" ? t("calendar.delivery.inTransit") : detail.status === "unconfirmed" ? t("calendar.delivery.unconfirmed") : null,
      ]
        .filter((x): x is string => x != null)
        .join(" · ");
  }
}
