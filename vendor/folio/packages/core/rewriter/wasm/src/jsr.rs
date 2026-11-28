use std::error::Error;

use js::{
	Rewriter,
	cfg::{Config, Flags, UrlRewriter},
};
use js_sys::Function;
use oxc::{allocator::StringBuilder, diagnostics::OxcDiagnostic};
use wasm_bindgen::JsValue;
use web_sys::Url;

use crate::error::RewriterError;

pub struct WasmUrlRewriter<'a>(&'a Function);

impl<'a> WasmUrlRewriter<'a> {
	pub fn new(encode_url: &'a Function) -> Self {
		Self(encode_url)
	}
}

impl UrlRewriter for WasmUrlRewriter<'_> {
	fn rewrite(
		&self,
		_cfg: &Config,
		flags: &Flags,
		url: &str,
		builder: &mut StringBuilder,
		module: bool,
	) -> std::result::Result<(), Box<dyn Error + Sync + Send>> {
		let url = Url::new_with_base(url, &flags.base)
			.map_err(RewriterError::from)?
			.to_string();

		let rewritten = self
			.0
			.call2(&JsValue::NULL, &url.into(), &JsValue::from_bool(module))
			.map_err(RewriterError::from)?
			.as_string()
			.ok_or_else(|| RewriterError::not_str("url rewriter output"))?;

		builder.push_str(&rewritten);

		Ok(())
	}
}

pub type JsRewriter = Rewriter;

pub fn create_js() -> JsRewriter {
	Rewriter::new()
}

#[cfg(feature = "debug")]
pub fn format_errors(errors: Vec<OxcDiagnostic>, source: &str, js: &str) -> Vec<String> {
	if errors.is_empty() {
		return Vec::new();
	}
	let named = std::sync::Arc::new(
		oxc::diagnostics::NamedSource::new(source, js.to_string()).with_language("javascript"),
	);
	errors
		.into_iter()
		.map(|error| format!("{}", error.with_source_code(named.clone())))
		.collect()
}

#[cfg(not(feature = "debug"))]
pub fn format_errors(errors: Vec<OxcDiagnostic>, source: &str, _js: &str) -> Vec<String> {
	errors
		.into_iter()
		.map(|error| format!("{source}: {error}"))
		.collect()
}

fn js_whitespace_length(bytes: &[u8]) -> usize {
	match bytes {
		[b'\t' | b'\n' | 0x0b | 0x0c | b'\r' | b' ', ..] => 1,
		[0xc2, 0xa0, ..] => 2,
		[0xe1, 0x9a, 0x80, ..]
		| [0xe2, 0x80, 0x80..=0x8a | 0xa8 | 0xa9 | 0xaf, ..]
		| [0xe2, 0x81, 0x9f, ..]
		| [0xe3, 0x80, 0x80, ..]
		| [0xef, 0xbb, 0xbf, ..] => 3,
		_ => 0,
	}
}

fn strict_directive_end(js: &[u8]) -> Option<usize> {
	let mut start = 0;
	loop {
		let length = js_whitespace_length(&js[start..]);
		if length == 0 {
			break;
		}
		start += length;
	}
	let rest = &js[start..];
	let quote = *rest.first().filter(|quote| matches!(quote, b'"' | b'\''))?;
	let rest = rest[1..].strip_prefix(b"use strict")?;
	let rest = rest.strip_prefix(&[quote])?;
	let rest = rest.strip_prefix(b";").unwrap_or(rest);
	Some(js.len() - rest.len())
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn push_base64(output: &mut Vec<u8>, bytes: &[u8]) {
	let mut chunks = bytes.chunks_exact(3);
	for chunk in &mut chunks {
		let value = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
		output.extend_from_slice(&[
			BASE64[(value >> 18) as usize & 63],
			BASE64[(value >> 12) as usize & 63],
			BASE64[(value >> 6) as usize & 63],
			BASE64[value as usize & 63],
		]);
	}
	match *chunks.remainder() {
		[a] => {
			let value = u32::from(a) << 16;
			output.extend_from_slice(&[
				BASE64[(value >> 18) as usize & 63],
				BASE64[(value >> 12) as usize & 63],
				b'=',
				b'=',
			]);
		}
		[a, b] => {
			let value = (u32::from(a) << 16) | (u32::from(b) << 8);
			output.extend_from_slice(&[
				BASE64[(value >> 18) as usize & 63],
				BASE64[(value >> 12) as usize & 63],
				BASE64[(value >> 6) as usize & 63],
				b'=',
			]);
		}
		_ => {}
	}
}

pub fn sourcemap_prelude(js: &[u8], map: &[u8], pushfn: &str, tag: &str) -> Vec<u8> {
	let mut output =
		Vec::with_capacity(js.len() + pushfn.len() + map.len().div_ceil(3) * 4 + tag.len() + 10);
	let end = strict_directive_end(js).unwrap_or(0);
	if end != 0 {
		output.extend_from_slice(&js[..end]);
		output.push(b'\n');
	}
	output.extend_from_slice(pushfn.as_bytes());
	output.extend_from_slice(b"(\"");
	push_base64(&mut output, map);
	output.extend_from_slice(b"\", \"");
	output.extend_from_slice(tag.as_bytes());
	output.extend_from_slice(b"\");");
	if end == 0 {
		output.push(b'\n');
	}
	output.extend_from_slice(&js[end..]);
	output
}
