/* 无界译 · 文本分段与字幕解析（无 DOM 依赖） */
(function (BT) {
  'use strict';

  var CJK_TARGET = /^(zh|ja|ko|yue|wuu|th)(-|$)/i;

  function normalizeText(text) {
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  }

  function graphemes(str) {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      try {
        var seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
        return Array.from(seg.segment(str), function (x) { return x.segment; });
      } catch (err) { /* fall through */ }
    }
    return Array.from(str);
  }

  function encodedSize(str) {
    try { return encodeURIComponent(str).length; } catch (err) { return str.length * 9; }
  }

  function isCJKChar(char) {
    if (!char) return false;
    return /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char);
  }

  // PDF / 网页复制出来的日文常带硬换行。日中之间不能补空格，
  // 英文断行才需要补一个空格。
  function collapseSoftBreaks(raw) {
    var lines = String(raw).split('\n');
    var output = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (!output) {
        output = line;
        continue;
      }
      var left = output.charAt(output.length - 1);
      var right = line.charAt(0);
      output += (isCJKChar(left) || isCJKChar(right)) ? line : ' ' + line;
    }
    return output.replace(/[ \t\u00a0]+/g, ' ').trim();
  }

  function splitSentences(text) {
    if (!text) return [];
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      try {
        var seg = new Intl.Segmenter(undefined, { granularity: 'sentence' });
        var out = Array.from(seg.segment(text), function (x) { return x.segment; });
        if (out.length) return out;
      } catch (err) { /* fall through */ }
    }
    var result = [];
    var re = /[^。！？!?；;…\n]+(?:[。！？!?；;…]+[”’"'』」）)\]]*\s*|$)/g;
    var match;
    while ((match = re.exec(text)) !== null) {
      if (match[0]) result.push(match[0]);
      if (re.lastIndex === match.index) re.lastIndex += 1;
    }
    return result.length ? result : [text];
  }

  /**
   * 把一段文字切成不超过字符数 / URL 编码字节数的片段。
   * targetChars 是目标长度：达到目标后的下一个句子边界就收尾；
   * 单句超过 maxChars 时才按字素硬切。
   */
  function packParagraph(text, options) {
    options = options || {};
    var maxChars = Math.max(10, Number(options.maxChars) || 3000);
    var targetChars = Math.max(10, Math.min(maxChars, Number(options.targetChars) || maxChars));
    var maxEncoded = Number(options.maxEncodedBytes) || 0;
    var segments = splitSentences(text);
    var chunks = [];
    var buffer = '';
    var cost = 0;

    function flush() {
      if (buffer) chunks.push(buffer);
      buffer = '';
      cost = 0;
    }
    function canAdd(piece, pieceCost) {
      if (buffer.length + piece.length > maxChars) return false;
      if (maxEncoded && cost + pieceCost > maxEncoded) return false;
      return true;
    }
    function append(piece, pieceCost) {
      buffer += piece;
      cost += pieceCost;
    }
    function closeIfFull() {
      if (buffer && buffer.length >= targetChars) flush();
    }

    for (var i = 0; i < segments.length; i++) {
      var segment = segments[i];
      if (!segment) continue;
      closeIfFull();
      var segCost = encodedSize(segment);
      if (canAdd(segment, segCost)) {
        append(segment, segCost);
        continue;
      }
      if (buffer) flush();
      if (canAdd(segment, segCost)) {
        append(segment, segCost);
        continue;
      }
      // 单个句子超过上限，按字素切分
      var units = graphemes(segment);
      for (var j = 0; j < units.length; j++) {
        var unit = units[j];
        var unitCost = encodedSize(unit);
        if (buffer && !canAdd(unit, unitCost)) flush();
        append(unit, unitCost);
      }
    }
    flush();

    // 避免最后剩一个很短的尾巴：能并入上一段就并入，且不突破上限。
    if (chunks.length > 1) {
      var last = chunks[chunks.length - 1];
      var previous = chunks[chunks.length - 2];
      var merged = previous + last;
      var mergedCount = merged.length;
      if (last.length < targetChars * 0.35 && mergedCount <= maxChars &&
        (!maxEncoded || encodedSize(merged) <= maxEncoded)) {
        chunks[chunks.length - 2] = merged;
        chunks.pop();
      }
    }
    return chunks;
  }

  function makeParagraph(id, source, chunks, after, extra) {
    var paragraph = {
      id: id,
      source: source,
      chunks: chunks.map(function (text, index) {
        return { id: id + 'c' + index, text: text, paragraphId: id, index: index };
      }),
      after: after || ''
    };
    if (extra) {
      Object.keys(extra).forEach(function (key) { paragraph[key] = extra[key]; });
    }
    return paragraph;
  }

  function groupShortParagraphs(paragraphs, options) {
    options = options || {};
    var maxChars = Number(options.maxChars) || 3000;
    var targetChars = Math.min(maxChars, Number(options.targetChars) || maxChars);
    var groupLimit = Math.min(maxChars, targetChars);
    var maxEncodedBytes = Number(options.maxEncodedBytes) || 0;
    var separator = options.separator || '\n\n';
    var maxGroup = Number(options.maxGroup) || 160;
    var shortLimit = Number(options.shortLimit) || 180;
    var result = [];
    var index = 0;

    while (index < paragraphs.length) {
      var first = paragraphs[index];
      var group = [first];
      var totalChars = first.source.length;
      var totalEncoded = encodedSize(first.source);
      var nextIndex = index + 1;

      if (first.chunks.length === 1 && first.source.length <= shortLimit) {
        while (nextIndex < paragraphs.length && group.length < maxGroup) {
          var previous = group[group.length - 1];
          var next = paragraphs[nextIndex];
          if (previous.after !== separator) break;
          if (next.chunks.length !== 1 || next.source.length > shortLimit) break;
          var joinCost = encodedSize(separator + next.source);
          if (totalChars + separator.length + next.source.length > groupLimit * 0.96) break;
          if (maxEncodedBytes && totalEncoded + joinCost > maxEncodedBytes * 0.92) break;
          group.push(next);
          totalChars += separator.length + next.source.length;
          totalEncoded += joinCost;
          nextIndex += 1;
        }
      }

      if (group.length > 1) {
        var source = group.map(function (paragraph) { return paragraph.source; }).join(separator);
        var last = group[group.length - 1];
        var grouped = makeParagraph('g' + index, source, [source], last.after, {
          grouped: true,
          subSources: group.map(function (paragraph) { return paragraph.source; })
        });
        result.push(grouped);
        index = nextIndex;
      } else {
        result.push(first);
        index += 1;
      }
    }
    return result;
  }

  function splitGroupedTranslation(paragraph, translation) {
    if (!paragraph || !paragraph.subSources || !translation) return null;
    var sources = paragraph.subSources;
    var parts = String(translation).split(/\n{2,}/).map(function (part) {
      return part.trim();
    }).filter(Boolean);
    if (parts.length !== sources.length) {
      parts = String(translation).split(/\n+/).map(function (part) {
        return part.trim();
      }).filter(Boolean);
    }
    if (parts.length !== sources.length) return null;
    return sources.map(function (source, i) {
      return { source: source, translation: parts[i] };
    });
  }

  function buildTextDoc(text, options) {
    options = options || {};
    var normalized = normalizeText(text);
    var maxChars = options.maxChars;
    var targetChars = Math.min(Number(maxChars) || 3000, Number(options.targetChars) || Number(maxChars) || 3000);
    var maxEncodedBytes = options.maxEncodedBytes;
    var paragraphs = [];

    if (options.mode === 'line') {
      var lines = normalized.split('\n');
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line.trim()) {
          if (paragraphs.length) paragraphs[paragraphs.length - 1].after += '\n';
          continue;
        }
        var source = line.replace(/[ \t\u00a0]+/g, ' ').trim();
        var after = i < lines.length - 1 ? '\n' : '';
        paragraphs.push(makeParagraph('p' + paragraphs.length, source,
          packParagraph(source, { maxChars: maxChars, targetChars: targetChars, maxEncodedBytes: maxEncodedBytes }), after));
      }
      if (options.groupShortParagraphs) {
        paragraphs = groupShortParagraphs(paragraphs, {
          maxChars: maxChars,
          targetChars: targetChars,
          maxEncodedBytes: maxEncodedBytes,
          separator: '\n',
          shortLimit: 240
        });
      }
    } else {
      var parts = normalized.split(/(\n{2,})/);
      for (var p = 0; p < parts.length; p++) {
        if (p % 2 === 1) {
          if (paragraphs.length) paragraphs[paragraphs.length - 1].after += parts[p];
          continue;
        }
        var raw = parts[p];
        if (!raw.trim()) {
          if (paragraphs.length) paragraphs[paragraphs.length - 1].after += raw;
          continue;
        }
        var paragraphSource = collapseSoftBreaks(raw);
        if (!paragraphSource) continue;
        paragraphs.push(makeParagraph('p' + paragraphs.length, paragraphSource,
          packParagraph(paragraphSource, { maxChars: maxChars, targetChars: targetChars, maxEncodedBytes: maxEncodedBytes }), ''));
      }
      if (options.groupShortParagraphs) {
        paragraphs = groupShortParagraphs(paragraphs, {
          maxChars: maxChars,
          targetChars: targetChars,
          maxEncodedBytes: maxEncodedBytes
        });
      }
    }

    return {
      type: 'text',
      original: normalized,
      paragraphs: paragraphs,
      subtitle: null
    };
  }

  function detectDocType(text) {
    var value = normalizeText(text);
    var head = value.slice(0, 4000);
    if (/^\s*WEBVTT(?:\s|$)/m.test(head)) return 'vtt';
    if (/-->/.test(head) && /(?:^|\n)\s*\d{1,6}\s*\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(head)) return 'srt';
    return 'text';
  }

  function parseSubtitles(text) {
    var normalized = normalizeText(text).trim();
    if (!normalized) return null;
    var blocks = normalized.split(/\n{2,}/);
    var cues = [];
    var header = null;
    var isVtt = /^\s*WEBVTT(?:\s|$)/.test(normalized);

    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (!block.trim()) continue;
      var lines = block.split('\n');
      var timingIndex = -1;
      for (var j = 0; j < lines.length; j++) {
        if (lines[j].indexOf('-->') !== -1) { timingIndex = j; break; }
      }
      if (timingIndex === -1) {
        if (!cues.length) header = header ? header + '\n\n' + block : block;
        continue;
      }
      var head = lines.slice(0, timingIndex + 1);
      var body = lines.slice(timingIndex + 1).join('\n').trim();
      cues.push({
        index: cues.length,
        head: head,
        timing: lines[timingIndex].trim(),
        text: body
      });
    }
    if (!cues.length) return null;
    return { format: isVtt ? 'vtt' : 'srt', header: header, cues: cues };
  }

  function serializeSubtitle(doc, translateCue) {
    if (!doc || !doc.subtitle) return '';
    var subtitle = doc.subtitle;
    var blocks = [];
    if (subtitle.header) blocks.push(subtitle.header);
    var byId = {};
    doc.paragraphs.forEach(function (p) { byId[p.id] = p; });
    subtitle.cues.forEach(function (cue) {
      var paragraph = byId[cue.paragraphId];
      var translated = paragraph ? translateCue(paragraph, cue) : '';
      if (!translated) translated = cue.text;
      blocks.push(cue.head.join('\n') + '\n' + translated);
    });
    return blocks.join('\n\n') + '\n';
  }

  function buildDoc(text, options) {
    options = options || {};
    var normalized = normalizeText(text);
    var type = options.type || detectDocType(normalized);
    if (type === 'srt' || type === 'vtt') {
      var subtitle = parseSubtitles(normalized);
      if (subtitle && subtitle.cues.length) {
        var paragraphs = subtitle.cues.map(function (cue, index) {
          var source = collapseSoftBreaks(cue.text);
          var paragraph = makeParagraph('p' + index, source,
            packParagraph(source, { maxChars: options.maxChars, targetChars: options.targetChars, maxEncodedBytes: options.maxEncodedBytes }),
            '', { cueIndex: index });
          cue.paragraphId = paragraph.id;
          return paragraph;
        });
        return {
          type: subtitle.format,
          original: normalized,
          paragraphs: paragraphs,
          subtitle: subtitle
        };
      }
    }
    return buildTextDoc(normalized, options);
  }

  function joinerFor(target) {
    return CJK_TARGET.test(String(target || '')) ? '' : ' ';
  }

  function translateParagraph(paragraph, translations, target, fallbackSource) {
    var join = joinerFor(target);
    var parts = [];
    for (var i = 0; i < paragraph.chunks.length; i++) {
      var chunk = paragraph.chunks[i];
      var translated = translations instanceof Map ? translations.get(chunk.id) : translations[chunk.id];
      if (translated == null || translated === '') {
        translated = fallbackSource ? chunk.text : '';
      }
      parts.push(translated);
    }
    return parts.join(join);
  }

  function assembleText(doc, translations, target, options) {
    options = options || {};
    return doc.paragraphs.map(function (paragraph) {
      return translateParagraph(paragraph, translations, target, !!options.fallbackSource) + (paragraph.after || '');
    }).join('');
  }

  function assembleSubtitle(doc, translations, target) {
    return serializeSubtitle(doc, function (paragraph) {
      return translateParagraph(paragraph, translations, target, true);
    });
  }

  function assemblePlain(doc, translations, target, options) {
    options = options || {};
    return doc.paragraphs.map(function (paragraph) {
      return translateParagraph(paragraph, translations, target, !!options.fallbackSource);
    }).filter(function (text) { return text !== ''; }).join('\n\n');
  }

  function flattenChunks(doc) {
    var chunks = [];
    doc.paragraphs.forEach(function (paragraph) {
      paragraph.chunks.forEach(function (chunk) { chunks.push(chunk); });
    });
    return chunks;
  }

  function stats(doc) {
    var chunks = flattenChunks(doc);
    var chars = doc.paragraphs.reduce(function (sum, p) { return sum + p.source.length; }, 0);
    return {
      paragraphs: doc.paragraphs.length,
      chunks: chunks.length,
      chars: chars,
      type: doc.type,
      cues: doc.subtitle ? doc.subtitle.cues.length : 0
    };
  }

  BT.Chunker = {
    normalizeText: normalizeText,
    collapseSoftBreaks: collapseSoftBreaks,
    detectDocType: detectDocType,
    splitSentences: splitSentences,
    packParagraph: packParagraph,
    buildDoc: buildDoc,
    parseSubtitles: parseSubtitles,
    serializeSubtitle: serializeSubtitle,
    groupShortParagraphs: groupShortParagraphs,
    splitGroupedTranslation: splitGroupedTranslation,
    joinerFor: joinerFor,
    translateParagraph: translateParagraph,
    assembleText: assembleText,
    assembleSubtitle: assembleSubtitle,
    assemblePlain: assemblePlain,
    flattenChunks: flattenChunks,
    stats: stats
  };
})(globalThis.BT = globalThis.BT || {});
