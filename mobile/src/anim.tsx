import React, { useEffect, useRef } from "react";
import { Animated, Easing } from "react-native";
import { useReduceMotion } from "./responsive";

/**
 * Plays an enter animation when mounted. Give it a changing `key` to replay it
 * (e.g. on tab change). `dir` slides in from the right (1) or left (-1); 0 = lift only.
 * Uses the native driver, so it stays smooth while the screen below is busy.
 */
export function Enter({
  children,
  dir = 0,
  distance = 28,
}: {
  children: React.ReactNode;
  dir?: -1 | 0 | 1;
  distance?: number;
}) {
  const reduceMotion = useReduceMotion();
  const p = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  useEffect(() => {
    if (reduceMotion) {
      p.setValue(1); // no sliding/zooming for people who turned animations off
      return;
    }
    Animated.timing(p, {
      toValue: 1,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [p, reduceMotion]);
  return (
    <Animated.View
      style={{
        flex: 1,
        opacity: p,
        transform: [
          { translateX: p.interpolate({ inputRange: [0, 1], outputRange: [dir * distance, 0] }) },
          { translateY: p.interpolate({ inputRange: [0, 1], outputRange: [dir === 0 ? 14 : 6, 0] }) },
          { scale: p.interpolate({ inputRange: [0, 1], outputRange: [0.985, 1] }) },
        ],
      }}
    >
      {children}
    </Animated.View>
  );
}
