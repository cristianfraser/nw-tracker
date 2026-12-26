import { QueryClient, QueryObserver, type QueryObserverOptions } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { chosenKeyView, type ChosenFailure } from "./chosenKeyView";

/** An observer on the page's options, and the view it would draw at each step. */
function page() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const refused = new Set<number>();
  const options = (year: number): QueryObserverOptions<{ year: number }> => ({
    queryKey: ["synthetic-return", year],
    queryFn: async () => {
      if (refused.has(year)) throw new Error(`refused ${year}`);
      return { year };
    },
    placeholderData: (prev) => prev,
  });
  let year = 2098;
  let failure: ChosenFailure | null = null;
  const observer = new QueryObserver(client, options(year));
  const unsubscribe = observer.subscribe(() => {});
  const view = () => {
    const next = chosenKeyView(observer.getCurrentResult(), year, failure);
    failure = next.failure;
    return next.view;
  };
  const pick = (y: number) => {
    year = y;
    observer.setOptions(options(y));
  };
  const settled = async () => {
    while (observer.getCurrentResult().isFetching) await new Promise((r) => setTimeout(r, 0));
  };
  return { refused, observer, view, pick, settled, unsubscribe };
}

describe("chosenKeyView", () => {
  it("holds the previous choice dimmed, then a failed one's error through its refetches, never the previous figures", async () => {
    const p = page();
    await p.settled();
    expect(p.view()).toEqual({ data: { year: 2098 }, error: null, loading: false });

    p.refused.add(2097);
    p.pick(2097);
    expect(p.view()).toEqual({ data: { year: 2098 }, error: null, loading: true });
    await p.settled();
    const failed = p.view();
    expect(failed).toMatchObject({ data: undefined, loading: false, error: new Error("refused 2097") });

    const refetch = p.observer.refetch();
    // The query itself would draw 2098 here.
    expect(p.observer.getCurrentResult()).toMatchObject({ data: { year: 2098 }, isPlaceholderData: true });
    expect(p.view()).toEqual(failed);
    await refetch;
    expect(p.view()).toMatchObject({ data: undefined, loading: false, error: new Error("refused 2097") });

    p.refused.clear();
    await p.observer.refetch();
    expect(p.view()).toEqual({ data: { year: 2097 }, error: null, loading: false });
    p.unsubscribe();
  });

  it("shows another choice's own figures after a failure", async () => {
    const p = page();
    await p.settled();
    p.view();
    p.refused.add(2097);
    p.pick(2097);
    await p.settled();
    p.view();
    p.pick(2098);
    expect(p.view()).toMatchObject({ data: { year: 2098 }, error: null });
    await p.settled();
    p.unsubscribe();
  });
});
