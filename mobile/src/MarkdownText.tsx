import React from "react";
import { Linking, Text, View } from "react-native";
import { parseMarkdownLite, type Block, type Inline } from "./lib/markdown-lite";
import { c } from "./theme";

function inline(nodes: Inline[], key = "i"): React.ReactNode {
  return nodes.map((n, i) => {
    const k = `${key}${i}`;
    switch (n.t) {
      case "text":
        return n.v;
      case "bold":
        return <Text key={k} style={{ fontWeight: "800" }}>{inline(n.c, k)}</Text>;
      case "italic":
        return <Text key={k} style={{ fontStyle: "italic" }}>{inline(n.c, k)}</Text>;
      case "code":
        return <Text key={k} style={{ fontFamily: "monospace", backgroundColor: c.card2 }}>{n.v}</Text>;
      case "link":
        return (
          <Text key={k} style={{ color: c.accentLabel, textDecorationLine: "underline" }} onPress={() => Linking.openURL(n.href).catch(() => {})}>
            {inline(n.c, k)}
          </Text>
        );
    }
  });
}

function block(b: Block, i: number): React.ReactNode {
  const base = { color: c.text, fontSize: 14, lineHeight: 20 } as const;
  switch (b.t) {
    case "heading":
      return <Text key={i} accessibilityRole="header" style={{ ...base, fontWeight: "800", fontSize: b.level === 1 ? 18 : b.level === 2 ? 16 : 14 }}>{inline(b.c)}</Text>;
    case "p":
      return <Text key={i} style={base}>{inline(b.c)}</Text>;
    case "ul":
    case "ol":
      return (
        <View key={i} style={{ gap: 3 }}>
          {b.items.map((it, j) => (
            <Text key={j} style={base}>{b.t === "ul" ? "•  " : `${j + 1}.  `}{inline(it)}</Text>
          ))}
        </View>
      );
    case "checklist":
      return (
        <View key={i} style={{ gap: 3 }}>
          {b.items.map((it, j) => (
            <Text key={j} style={{ ...base, opacity: it.checked ? 0.6 : 1, textDecorationLine: it.checked ? "line-through" : "none" }}>
              {it.checked ? "☑  " : "☐  "}{inline(it.c)}
            </Text>
          ))}
        </View>
      );
    case "quote":
      return <Text key={i} style={{ ...base, fontStyle: "italic", borderLeftWidth: 2, borderLeftColor: c.accent, paddingLeft: 10 }}>{inline(b.c)}</Text>;
    case "code":
      return <Text key={i} style={{ ...base, fontFamily: "monospace", fontSize: 12, backgroundColor: c.card2, padding: 8 }}>{b.v}</Text>;
    case "hr":
      return <View key={i} style={{ height: 1, backgroundColor: c.border }} />;
  }
}

/** Renders a secure note from a parsed AST: no HTML, links limited to http/https/mailto. */
export function MarkdownText({ source }: { source: string }) {
  return <View style={{ gap: 8 }}>{parseMarkdownLite(source).map(block)}</View>;
}
