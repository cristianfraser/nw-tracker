import { memo, type ComponentType } from "react";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";

/**
 * A memoized `Component` that still follows the display preferences. The app re-renders top-down
 * on a number-format or language change so that plain format helpers run again (`AppTree`); a
 * memoized component cuts that off for everything under it, so this one subscribes by itself.
 * For a tile whose page re-renders far more often than the tile's own props change.
 */
export function memoWithDisplayPreferences<P extends object>(Component: ComponentType<P>): ComponentType<P> {
  function Memoized(props: P) {
    useDisplayPreferences();
    return <Component {...props} />;
  }
  Memoized.displayName = `Memoized(${Component.displayName ?? Component.name})`;
  return memo(Memoized) as unknown as ComponentType<P>;
}
