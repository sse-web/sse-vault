import React from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { BlurView } from "expo-blur";
import { c } from "./theme";

/** Android needs this flag for a real blur; iOS/other platforms ignore it. */
const ANDROID_BLUR = { experimentalBlurMethod: "dimezisBlurView" } as Record<string, unknown>;

/** A soft radial glow made of stacked translucent circles (smooth even without native blur). */
function Glow({ x, y, size, color, alpha }: { x: number; y: number; size: number; color: string; alpha: number }) {
  const steps = 9;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: x - size / 2,
        top: y - size / 2,
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {Array.from({ length: steps }).map((_, i) => {
        const d = size * (1 - (i / steps) * 0.9);
        return (
          <View
            key={i}
            style={{
              position: "absolute",
              width: d,
              height: d,
              borderRadius: d / 2,
              backgroundColor: color,
              opacity: (alpha / steps) * 1.7,
            }}
          />
        );
      })}
    </View>
  );
}

/**
 * Full-window colour backdrop for the Liquid Glass theme. Renders nothing for
 * every other theme. One static blur layer keeps this cheap.
 */
export function GlassBackground() {
  const { width: W, height: H } = useWindowDimensions();
  if (!c.glass) return null;
  const a = c.isLight ? 0.7 : 0.62;
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Glow x={W * 0.12} y={H * 0.1} size={W * 1.15} color={c.glow[0]} alpha={a} />
      <Glow x={W * 0.98} y={H * 0.45} size={W * 1.0} color={c.glow[1]} alpha={a * 0.9} />
      <Glow x={W * 0.3} y={H * 0.98} size={W * 1.1} color={c.glow[2]} alpha={a * 0.8} />
      <BlurView
        intensity={c.isLight ? 45 : 55}
        tint={c.isLight ? "light" : "dark"}
        style={StyleSheet.absoluteFill}
        {...ANDROID_BLUR}
      />
    </View>
  );
}

/** Real backdrop blur for floating chrome (tab bar, snackbars). Only mounted on the glass theme. */
export function GlassBlur({ intensity = 70 }: { intensity?: number }) {
  if (!c.glass) return null;
  return (
    <BlurView
      pointerEvents="none"
      intensity={intensity}
      tint={c.isLight ? "light" : "dark"}
      style={StyleSheet.absoluteFill}
      {...ANDROID_BLUR}
    />
  );
}
