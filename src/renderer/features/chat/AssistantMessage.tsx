import { memo, useRef, useState } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { createLowlight } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import yaml from "highlight.js/lib/languages/yaml";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const highlighter = createLowlight({ bash, json, yaml });
const markdownPlugins = [remarkGfm];

function CodeBlock({ language, text }: { language: string; text: string }) {
  const region = useRef<HTMLPreElement>(null);
  const [copy, setCopy] = useState<{ text: string; status: string }>();
  const grammar = language === "sh" ? "bash" : language;
  const code = highlighter.registered(grammar)
    ? toJsxRuntime(highlighter.highlight(grammar, text), { Fragment, jsx, jsxs })
    : text;

  function copyCode() {
    let copied = false;
    function writePlainText(event: ClipboardEvent) {
      if (!event.clipboardData) return;
      event.clipboardData.setData("text/plain", text);
      event.preventDefault();
      copied = true;
    }

    // Electron allows the native copy action during a user gesture under the existing policy.
    document.addEventListener("copy", writePlainText);
    try {
      copied = document.execCommand("copy") && copied;
    } catch {
      copied = false;
    } finally {
      document.removeEventListener("copy", writePlainText);
    }

    if (copied) {
      setCopy({ text, status: "Скопировано" });
      return;
    }
    const selection = window.getSelection();
    if (region.current && selection) {
      const range = document.createRange();
      range.selectNodeContents(region.current);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    setCopy({ text, status: "Для ручного копирования нажмите Ctrl+C или ⌘C." });
  }

  return (
    <figure className="answer-code">
      <figcaption>
        <span>{language || "text"}</span>
        <button type="button" onClick={copyCode}>
          Копировать
        </button>
      </figcaption>
      <pre ref={region} role="region" tabIndex={0} aria-label="Содержимое блока">
        <code>{code}</code>
      </pre>
      <div className="copy-status" role="status">
        {copy?.text === text && copy.status}
      </div>
    </figure>
  );
}

const markdownComponents: Components = {
  pre({ node }) {
    const code = node?.children[0];
    if (code?.type !== "element") return null;
    const classNames = code.properties.className;
    const language = Array.isArray(classNames)
      ? String(classNames[0] ?? "").replace(/^language-/, "")
      : "";
    const content = code.children[0];
    // Markdown's HTML projection appends one newline to a non-empty code value.
    const text = content?.type === "text" ? content.value.replace(/\n$/, "") : "";
    return <CodeBlock language={language} text={text} />;
  },
  table({ children }) {
    return (
      <div className="answer-table" role="region" aria-label="Таблица ответа" tabIndex={0}>
        <table>{children}</table>
      </div>
    );
  },
  th({ children, style }) {
    return (
      <th data-align={style?.textAlign} scope="col">
        {children}
      </th>
    );
  },
  td({ children, style }) {
    return <td data-align={style?.textAlign}>{children}</td>;
  },
  img({ alt }) {
    return alt;
  },
};

export const AssistantMessage = memo(function AssistantMessage({ text }: { text: string }) {
  return (
    <div className="chat-message assistant">
      <Markdown
        remarkPlugins={markdownPlugins}
        components={markdownComponents}
        skipHtml
        disallowedElements={["a"]}
        unwrapDisallowed
      >
        {text}
      </Markdown>
    </div>
  );
});
