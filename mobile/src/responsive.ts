import { useEffect, useState } from "react";
import { AccessibilityInfo, useWindowDimensions } from "react-native";
import { contentMaxWidth, windowClass, type WindowClass } from "./lib/responsive";

export type { WindowClass };

/** Window size class plus the width a content column should use. Updates on rotation / split-screen / fold. */
export function useResponsive(): { width: number; height: number; cls: WindowClass; maxWidth: number | undefined; landscape: boolean } {
  const { width, height } = useWindowDimensions();
  const cls = windowClass(width);
  return { width, height, cls, maxWidth: contentMaxWidth(cls), landscape: width > height };
}

/** True when the user asked the OS to reduce motion (Android "Remove animations" / iOS "Reduce Motion"). */
export function useReduceMotion(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((v) => alive && setOn(v)).catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (v) => setOn(Boolean(v)));
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return on;
}
