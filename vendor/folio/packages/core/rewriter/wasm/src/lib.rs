pub mod error;

use error::{Result, RewriterError};
use js::cfg::{Config, Flags};
use js_sys::{Function, Object, Reflect};
use jsr::{JsRewriter, WasmUrlRewriter, create_js, sourcemap_prelude};
use oxc::allocator::Allocator;
use wasm_bindgen::prelude::*;

mod jsr;

const SOURCEMAPS: u32 = 1;
const CAPTURE_ERRORS: u32 = 1 << 1;
const SCRAMITIZE: u32 = 1 << 2;
const DISABLE_COMPUTED_WRAP: u32 = 1 << 3;
const DESTRUCTURE_REWRITES: u32 = 1 << 4;
const MODULE: u32 = 1 << 5;
const INLINE_SOURCEMAP: u32 = 1 << 6;
const COLLECT_ERRORS: u32 = 1 << 7;
const STRIP_BOM: u32 = 1 << 8;

fn get_str(obj: &JsValue, k: &'static str) -> Result<String> {
	Reflect::get(obj, &k.into())?
		.as_string()
		.ok_or_else(|| RewriterError::not_str(k))
}

fn get_js_config(config: &Object) -> Result<Config> {
	Ok(Config {
		prefix: String::new(),

		wrapfn: get_str(config, "wrapfn")?,
		wrappropertybase: get_str(config, "wrappropertybase")?,
		wrappropertyfn: get_str(config, "wrappropertyfn")?,
		cleanrestfn: get_str(config, "cleanrestfn")?,
		importfn: get_str(config, "importfn")?,
		rewritefn: get_str(config, "rewritefn")?,
		wrappostmessagefn: get_str(config, "wrappostmessagefn")?,
		metafn: get_str(config, "metafn")?,
		pushsourcemapfn: get_str(config, "pushsourcemapfn")?,

		trysetfn: get_str(config, "trysetfn")?,
		errfn: get_str(config, "errfn")?,
		setrealmfn: get_str(config, "setrealmfn")?,
		templocid: get_str(config, "templocid")?,
		tempunusedid: get_str(config, "tempunusedid")?,
	})
}

fn flags_from_bits(bits: u32, base: String, sourcetag: String) -> Flags {
	Flags {
		base,
		sourcetag,
		is_module: bits & MODULE != 0,

		do_sourcemaps: bits & SOURCEMAPS != 0,
		capture_errors: bits & CAPTURE_ERRORS != 0,
		scramitize: bits & SCRAMITIZE != 0,
		disable_computed_wrap: bits & DISABLE_COMPUTED_WRAP != 0,
		destructure_rewrites: bits & DESTRUCTURE_REWRITES != 0,
	}
}

#[wasm_bindgen]
pub struct Rewriter {
	alloc: Allocator,
	js: JsRewriter,
	config: Option<Config>,
	map: Vec<u8>,
	errors: Vec<String>,
}

impl Rewriter {
	fn run(
		&mut self,
		js: &str,
		base: String,
		tag: String,
		bits: u32,
		encode_url: &Function,
		source: &str,
	) -> Result<Vec<u8>> {
		let config = self.config.as_ref().ok_or(RewriterError::Unconfigured)?;
		let flags = flags_from_bits(bits, base, tag);
		let rewriter = WasmUrlRewriter::new(encode_url);

		self.map.clear();
		self.errors.clear();
		let rewritten = self.js.rewrite(&self.alloc, js, config, flags, &rewriter);
		let result = rewritten.map(|out| {
			if bits & COLLECT_ERRORS != 0 {
				self.errors = jsr::format_errors(out.errors, source, js);
			}
			let code = out.js.as_slice();
			let code = if bits & STRIP_BOM != 0 {
				code.strip_prefix(b"\xef\xbb\xbf").unwrap_or(code)
			} else {
				code
			};
			if bits & SOURCEMAPS == 0 {
				code.to_vec()
			} else if bits & INLINE_SOURCEMAP != 0 {
				sourcemap_prelude(
					code,
					&out.sourcemap,
					&config.pushsourcemapfn,
					&out.flags.sourcetag,
				)
			} else {
				self.map.extend_from_slice(&out.sourcemap);
				code.to_vec()
			}
		});
		self.alloc.reset();
		Ok(result?)
	}
}

#[wasm_bindgen]
impl Rewriter {
	#[wasm_bindgen(constructor)]
	pub fn new() -> Result<Self> {
		Ok(Self {
			alloc: Allocator::default(),
			js: create_js(),
			config: None,
			map: Vec::new(),
			errors: Vec::new(),
		})
	}

	pub fn configure(&mut self, jsconfig: &Object) -> Result<()> {
		self.config = Some(get_js_config(jsconfig)?);
		Ok(())
	}

	pub fn rewrite(
		&mut self,
		js: &str,
		base: String,
		tag: String,
		flags: u32,
		encode_url: &Function,
		source: &str,
	) -> Result<String> {
		let out = self.run(js, base, tag, flags, encode_url, source)?;
		Ok(unsafe { String::from_utf8_unchecked(out) })
	}

	pub fn rewrite_bytes(
		&mut self,
		js: &[u8],
		base: String,
		tag: String,
		flags: u32,
		encode_url: &Function,
		source: &str,
	) -> Result<Vec<u8>> {
		let js = unsafe { std::str::from_utf8_unchecked(js) };
		self.run(js, base, tag, flags, encode_url, source)
	}

	pub fn take_map(&mut self) -> Vec<u8> {
		std::mem::take(&mut self.map)
	}

	pub fn take_errors(&mut self) -> Vec<String> {
		std::mem::take(&mut self.errors)
	}
}
