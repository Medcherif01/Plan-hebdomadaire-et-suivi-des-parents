'use strict';

// Shim léger et autonome d'iconv-lite pour Cloudflare Workers.
// Fournit l'API complète attendue par raw-body et body-parser (encodingExists, decode, getDecoder, encode, getEncoder)
// en s'appuyant sur TextDecoder/TextEncoder natifs, sans charger ./streams ni les lourdes tables DBCS.

var ALIASES = {
  utf8: 'utf-8',
  unicode11utf8: 'utf-8',
  utf16le: 'utf-16le',
  ucs2: 'utf-16le',
  utf16be: 'utf-16be',
  utf16: 'utf-16le',
  ascii: 'ascii',
  usascii: 'ascii',
  latin1: 'latin1',
  iso88591: 'latin1',
  l1: 'latin1',
  binary: 'latin1',
  cp1252: 'windows-1252',
  windows1252: 'windows-1252',
  win1252: 'windows-1252',
  cp1256: 'windows-1256',
  windows1256: 'windows-1256',
  win1256: 'windows-1256',
  iso88596: 'iso-8859-6',
  arabic: 'iso-8859-6',
  iso885915: 'iso-8859-15',
  latin9: 'iso-8859-15',
  cp1251: 'windows-1251',
  windows1251: 'windows-1251',
  koi8r: 'koi8-r',
  shiftjis: 'shift_jis',
  sjis: 'shift_jis',
  eucjp: 'euc-jp',
  euckr: 'euc-kr',
  gbk: 'gbk',
  gb2312: 'gbk',
  gb18030: 'gb18030',
  big5: 'big5',
  macintosh: 'macintosh',
  macroman: 'macintosh'
};

var _supportCache = Object.create(null);

function normalizeEncoding(encoding) {
  return String(encoding || '')
    .trim()
    .toLowerCase()
    .replace(/[^0-9a-z]/g, '');
}

function resolveEncodingLabel(encoding) {
  var norm = normalizeEncoding(encoding);
  if (!norm) return null;
  if (Object.prototype.hasOwnProperty.call(_supportCache, norm)) {
    return _supportCache[norm];
  }

  var candidate = Object.prototype.hasOwnProperty.call(ALIASES, norm)
    ? ALIASES[norm]
    : String(encoding).trim().toLowerCase();

  if (candidate === 'ascii' || candidate === 'latin1') {
    _supportCache[norm] = candidate;
    return candidate;
  }

  if (typeof TextDecoder === 'function') {
    try {
      new TextDecoder(candidate);
      _supportCache[norm] = candidate;
      return candidate;
    } catch (e) {}
  }

  _supportCache[norm] = null;
  return null;
}

function toUint8Array(input) {
  if (input == null) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') {
    if (typeof TextEncoder === 'function') {
      return new TextEncoder().encode(input);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(input, 'utf8');
    }
  }
  return new Uint8Array(input);
}

function decodeLatin1(bytes) {
  var len = bytes.length;
  if (len === 0) return '';
  var out = '';
  var chunkSize = 8192;
  for (var i = 0; i < len; i += chunkSize) {
    var end = Math.min(i + chunkSize, len);
    var codes = new Array(end - i);
    for (var j = i; j < end; j++) {
      codes[j - i] = bytes[j];
    }
    out += String.fromCharCode.apply(null, codes);
  }
  return out;
}

function decodeAscii(bytes) {
  var len = bytes.length;
  if (len === 0) return '';
  var out = '';
  var chunkSize = 8192;
  for (var i = 0; i < len; i += chunkSize) {
    var end = Math.min(i + chunkSize, len);
    var codes = new Array(end - i);
    for (var j = i; j < end; j++) {
      codes[j - i] = bytes[j] & 0x7f;
    }
    out += String.fromCharCode.apply(null, codes);
  }
  return out;
}

function assertSupportedEncoding(encoding) {
  var label = resolveEncodingLabel(encoding);
  if (!label) {
    throw new Error(
      "Encoding not recognized: '" + encoding + "' (searched as: '" + normalizeEncoding(encoding) + "')"
    );
  }
  return label;
}

function encodingExists(encoding) {
  return Boolean(resolveEncodingLabel(encoding));
}

function decode(buf, encoding, options) {
  var label = assertSupportedEncoding(encoding);
  if (typeof buf === 'string') return buf;
  var bytes = toUint8Array(buf);
  if (label === 'latin1') return decodeLatin1(bytes);
  if (label === 'ascii') return decodeAscii(bytes);

  var ignoreBOM = Boolean(options && options.stripBOM === false);
  var td = new TextDecoder(label, { fatal: false, ignoreBOM: ignoreBOM });
  return td.decode(bytes);
}

function getDecoder(encoding, options) {
  var label = assertSupportedEncoding(encoding);

  if (label === 'latin1') {
    return {
      write: function (buf) {
        return decodeLatin1(toUint8Array(buf));
      },
      end: function () {
        return '';
      }
    };
  }

  if (label === 'ascii') {
    return {
      write: function (buf) {
        return decodeAscii(toUint8Array(buf));
      },
      end: function () {
        return '';
      }
    };
  }

  var ignoreBOM = Boolean(options && options.stripBOM === false);
  var td = new TextDecoder(label, { fatal: false, ignoreBOM: ignoreBOM });
  return {
    write: function (buf) {
      return td.decode(toUint8Array(buf), { stream: true });
    },
    end: function () {
      return td.decode();
    }
  };
}

function encode(str, encoding) {
  var label = assertSupportedEncoding(encoding || 'utf8');
  var text = String(str == null ? '' : str);
  if (typeof Buffer !== 'undefined') {
    if (label === 'utf-8') return Buffer.from(text, 'utf8');
    if (label === 'latin1') return Buffer.from(text, 'latin1');
    if (label === 'ascii') return Buffer.from(text, 'ascii');
    if (label === 'utf-16le') return Buffer.from(text, 'utf16le');
    return Buffer.from(new TextEncoder().encode(text));
  }
  return new TextEncoder().encode(text);
}

function getEncoder(encoding) {
  var label = assertSupportedEncoding(encoding || 'utf8');
  return {
    write: function (str) {
      return encode(str, label);
    },
    end: function () {
      return undefined;
    }
  };
}

var iconv = {
  encodingExists: encodingExists,
  decode: decode,
  getDecoder: getDecoder,
  encode: encode,
  getEncoder: getEncoder,
  toEncoding: encode,
  fromEncoding: decode,
  supportsStreams: false,
  enableStreamingAPI: function () {},
  encodeStream: function () {
    throw new Error('iconv-lite Streaming API is not enabled.');
  },
  decodeStream: function () {
    throw new Error('iconv-lite Streaming API is not enabled.');
  },
  defaultCharUnicode: '\uFFFD',
  defaultCharSingleByte: '?',
  skipDecodeWarning: true,
  encodings: {}
};

module.exports = iconv;
