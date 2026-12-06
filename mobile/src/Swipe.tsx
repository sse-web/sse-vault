import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { usePrefs } from "./prefs";
import { c, radius } from "./theme";
import type { IconName } from "./ui";

const ACTION_W = 88;
const REVEAL_AT = 52;
const FULL_RATIO = 0.5;

// Only one row may stay open at a time.
let closeOpenRow: (() => void) | null = null;

type Kind = "archive" | "delete";

interface Props {
  children: React.ReactNode;
  /** Swipe right. Omit to disable archiving for this row. */
  onArchive?: () => unknown;
  /** Swipe left. Omit to disable deleting for this row. */
  onDelete?: () => unknown;
  archiveLabel?: string;
  archiveIcon?: IconName;
  /** Turn swipe off temporarily (e.g. while multi-select is active). */
  disabled?: boolean;
  /** Corner radius of the child card, so the actions sit flush behind it. */
  borderRadius?: number;
  /** Outer spacing (put the card's marginBottom here, not on the card). */
  style?: StyleProp<ViewStyle>;
}

/**
 * Swipe right = archive, swipe left = delete (to Trash).
 * Honors the user's Settings → Swipe actions preference; when swipe is off the
 * children are rendered untouched.
 */
export function SwipeableRow({
  children,
  onArchive,
  onDelete,
  archiveLabel = "Archive",
  archiveIcon = "archive-outline",
  disabled,
  borderRadius,
  style,
}: Props) {
  const { swipe } = usePrefs();
  const canArchive = !disabled && swipe.enabled && swipe.archive && Boolean(onArchive);
  const canDelete = !disabled && swipe.enabled && swipe.delete && Boolean(onDelete);

  const x = useRef(new Animated.Value(0)).current;
  const offsetRef = useRef(0);
  const startRef = useRef(0);
  const widthRef = useRef(0);
  const mountedRef = useRef(true);
  const [open, setOpen] = useState(false);
  const [rowW, setRowW] = useState(0);

  // Always read the latest props from inside the (memoised) PanResponder.
  const latest = useRef({ canArchive, canDelete, onArchive, onDelete });
  latest.current = { canArchive, canDelete, onArchive, onDelete };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closeOpenRow === closeSelfRef.current) closeOpenRow = null;
    };
  }, []);

  const animateTo = useCallback(
    (to: number, done?: () => void) => {
      offsetRef.current = to;
      Animated.timing(x, {
        toValue: to,
        duration: 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(done);
    },
    [x]
  );

  const close = useCallback(() => {
    setOpen(false);
    animateTo(0);
  }, [animateTo]);
  const closeSelfRef = useRef<() => void>(close);
  closeSelfRef.current = close;

  const fire = useCallback(
    (kind: Kind) => {
      const handler = kind === "archive" ? latest.current.onArchive : latest.current.onDelete;
      if (!handler) return;
      const w = widthRef.current || 360;
      setOpen(false);
      animateTo(kind === "archive" ? w : -w, async () => {
        try {
          await handler();
        } catch {
          /* the screen shows its own error */
        } finally {
          // Still mounted = nothing removed the row (cancelled / failed): bring it back.
          if (mountedRef.current) animateTo(0);
        }
      });
    },
    [animateTo]
  );

  const settle = useCallback(
    (vx: number) => {
      const v = offsetRef.current;
      const w = widthRef.current || 360;
      const { canArchive: ca, canDelete: cd } = latest.current;
      const flick = Math.abs(vx) > 1.1;

      if (v > 0 && ca) {
        if (v > w * FULL_RATIO || (flick && vx > 0 && v > REVEAL_AT)) return fire("archive");
        if (v > REVEAL_AT) return openAt(ACTION_W);
      } else if (v < 0 && cd) {
        if (-v > w * FULL_RATIO || (flick && vx < 0 && -v > REVEAL_AT)) return fire("delete");
        if (-v > REVEAL_AT) return openAt(-ACTION_W);
      }
      close();

      function openAt(to: number) {
        if (closeOpenRow && closeOpenRow !== closeSelfRef.current) closeOpenRow();
        closeOpenRow = closeSelfRef.current;
        setOpen(true);
        animateTo(to);
      }
    },
    [animateTo, close, fire]
  );

  const shouldClaim = (dx: number, dy: number) => {
    const { canArchive: ca, canDelete: cd } = latest.current;
    if (!ca && !cd) return false;
    return Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.6;
  };

  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, g) => shouldClaim(g.dx, g.dy),
        onMoveShouldSetPanResponder: (_, g) => shouldClaim(g.dx, g.dy),
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          x.stopAnimation((val) => {
            offsetRef.current = val;
          });
          startRef.current = offsetRef.current;
          if (closeOpenRow && closeOpenRow !== closeSelfRef.current) closeOpenRow();
        },
        onPanResponderMove: (_, g) => {
          const { canArchive: ca, canDelete: cd } = latest.current;
          const w = widthRef.current || 360;
          let v = startRef.current + g.dx;
          if (!ca) v = Math.min(v, 0);
          if (!cd) v = Math.max(v, 0);
          v = Math.max(-w, Math.min(w, v));
          offsetRef.current = v;
          x.setValue(v);
        },
        onPanResponderRelease: (_, g) => settle(g.vx),
        onPanResponderTerminate: () => close(),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // If the user switches swipe off while a row is open, snap it shut.
  useEffect(() => {
    if (!canArchive && !canDelete && offsetRef.current !== 0) {
      offsetRef.current = 0;
      x.setValue(0);
      setOpen(false);
    }
  }, [canArchive, canDelete, x]);

  if (!canArchive && !canDelete) {
    return <View style={style}>{children}</View>;
  }

  // The action layers slide in WITH the row (their inner edge follows the card's edge),
  // so they never show through translucent glass cards.
  const W = Math.max(rowW, 1);
  const leftTx = x.interpolate({ inputRange: [0, W], outputRange: [-W, 0], extrapolate: "clamp" });
  const rightTx = x.interpolate({ inputRange: [-W, 0], outputRange: [0, W], extrapolate: "clamp" });
  const r = borderRadius ?? radius.xl;

  return (
    <View
      style={[{ borderRadius: r, overflow: "hidden" }, style]}
      onLayout={(e) => {
        widthRef.current = e.nativeEvent.layout.width;
        setRowW(e.nativeEvent.layout.width);
      }}
    >
      {canArchive && (
        <Animated.View
          pointerEvents="box-none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: c.accent, transform: [{ translateX: leftTx }], justifyContent: "center", alignItems: "flex-end" },
          ]}
        >
          <Pressable
            onPress={() => fire("archive")}
            accessibilityRole="button"
            accessibilityLabel={archiveLabel}
            style={{ width: ACTION_W, alignItems: "center", justifyContent: "center", gap: 3, height: "100%" }}
          >
            <Ionicons name={archiveIcon} size={22} color={c.accentText} />
            <Text style={{ color: c.accentText, fontSize: 11, fontWeight: "800" }}>{archiveLabel}</Text>
          </Pressable>
        </Animated.View>
      )}
      {canDelete && (
        <Animated.View
          pointerEvents="box-none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: c.danger, transform: [{ translateX: rightTx }], justifyContent: "center", alignItems: "flex-start" },
          ]}
        >
          <Pressable
            onPress={() => fire("delete")}
            accessibilityRole="button"
            accessibilityLabel="Delete"
            style={{ width: ACTION_W, alignItems: "center", justifyContent: "center", gap: 3, height: "100%" }}
          >
            <Ionicons name="trash-outline" size={22} color="#fff" />
            <Text style={{ color: "#fff", fontSize: 11, fontWeight: "800" }}>Delete</Text>
          </Pressable>
        </Animated.View>
      )}

      <Animated.View style={{ transform: [{ translateX: x }] }} {...pan.panHandlers}>
        {children}
        {open ? (
          // While open, a tap on the card closes it instead of opening the entry.
          <Pressable onPress={close} style={StyleSheet.absoluteFill} accessibilityLabel="Close actions" />
        ) : null}
      </Animated.View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Undo snackbar                                                       */
/* ------------------------------------------------------------------ */

export interface SnackState {
  message: string;
  undo?: () => void | Promise<void>;
}

export function useUndoSnack() {
  const [snack, setSnack] = useState<SnackState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hide = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setSnack(null);
  }, []);

  const show = useCallback((message: string, undo?: () => void | Promise<void>) => {
    if (timer.current) clearTimeout(timer.current);
    setSnack({ message, undo });
    timer.current = setTimeout(() => setSnack(null), 6000);
  }, []);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  return { snack, show, hide };
}

export function UndoSnack({
  snack,
  onHide,
  bottom = 100,
}: {
  snack: SnackState | null;
  onHide: () => void;
  bottom?: number;
}) {
  if (!snack) return null;
  return (
    <View
      style={{
        position: "absolute",
        left: 16,
        right: 16,
        bottom,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        backgroundColor: c.card,
        borderWidth: 1,
        borderColor: c.borderStrong,
        borderRadius: 999,
        paddingLeft: 16,
        paddingRight: 6,
        paddingVertical: 6,
        elevation: 10,
      }}
    >
      <Text numberOfLines={1} style={{ color: c.text, fontSize: 13, fontWeight: "700", flex: 1 }}>
        {snack.message}
      </Text>
      {snack.undo ? (
        <Pressable
          onPress={() => {
            const undo = snack.undo;
            onHide();
            void undo?.();
          }}
          style={{ backgroundColor: c.accentSoft, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 }}
        >
          <Text style={{ color: c.accentLabel, fontSize: 12, fontWeight: "900" }}>Undo</Text>
        </Pressable>
      ) : null}
      <Pressable onPress={onHide} hitSlop={8} style={{ padding: 6 }}>
        <Ionicons name="close" size={16} color={c.muted} />
      </Pressable>
    </View>
  );
}
