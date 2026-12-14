import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, type NavigateFunction, type NavigateOptions, type To } from "react-router-dom";

/**
 * React Router v6's `useNavigate()` reads the location, so every component that calls it renders
 * again on every route change, memoized or not. A component that only navigates from an event
 * handler (a click on a map tile, a tour step) takes `useStableNavigate()` instead: one function
 * for the app's life that calls the router's latest `navigate`, so a route change renders only
 * what shows the route.
 */
const StableNavigateContext = createContext<NavigateFunction | null>(null);

/** Inside the router: the one component that follows the location to keep `navigate` current. */
export function StableNavigateProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const latest = useRef(navigate);
  useLayoutEffect(() => {
    latest.current = navigate;
  }, [navigate]);
  const [stable] = useState<NavigateFunction>(() => {
    function forward(to: To, options?: NavigateOptions): void;
    function forward(delta: number): void;
    function forward(to: To | number, options?: NavigateOptions): void {
      if (typeof to === "number") void latest.current(to);
      else void latest.current(to, options);
    }
    return forward;
  });
  return <StableNavigateContext.Provider value={stable}>{children}</StableNavigateContext.Provider>;
}

/** A `navigate` for event handlers that does not render its component on a route change. */
export function useStableNavigate(): NavigateFunction {
  const navigate = useContext(StableNavigateContext);
  if (navigate == null) throw new Error("useStableNavigate needs a StableNavigateProvider above it");
  return navigate;
}
