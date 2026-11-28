use std::cell::RefCell;

use oxc::{
	allocator::{Allocator, Vec},
	ast_visit::Visit,
	diagnostics::OxcDiagnostic,
	parser::{ParseOptions, Parser},
	span::SourceType,
};
use thiserror::Error;

pub mod cfg;
mod changes;
mod rewrite;
mod visitor;

use cfg::{Config, Flags, UrlRewriter};
use changes::JsChanges;
use visitor::Visitor;

#[derive(Error, Debug)]
pub enum RewriterError {
	#[error("transformer error: {0}")]
	Transformer(#[from] transform::TransformError),
	#[error("url rewriter error: {0}")]
	Url(Box<dyn std::error::Error + Sync + Send>),
	#[error("formatting error: {0}")]
	Formatting(#[from] std::fmt::Error),

	#[error("oxc panicked in parser: {0}")]
	OxcPanicked(String),
	#[error("Already rewriting")]
	AlreadyRewriting,
	#[error("Not rewriting")]
	NotRewriting,
	#[error("Changes left over")]
	Leftover,
}

#[derive(Debug)]
pub struct RewriteResult<'alloc> {
	pub js: Vec<'alloc, u8>,
	pub sourcemap: Vec<'alloc, u8>,

	pub errors: std::vec::Vec<OxcDiagnostic>,
	pub flags: Flags,
}

pub struct Rewriter {
	changes: RefCell<Option<JsChanges<'static, 'static>>>,
}

impl Default for Rewriter {
	fn default() -> Self {
		Self::new()
	}
}

impl Rewriter {
	fn take_changes<'alloc: 'data, 'data>(
		&'data self,
		alloc: &'alloc Allocator,
	) -> Result<JsChanges<'alloc, 'data>, RewriterError> {
		let mut slot = self
			.changes
			.try_borrow_mut()
			.map_err(|_| RewriterError::AlreadyRewriting)?;

		slot.take()
			.ok_or(RewriterError::AlreadyRewriting)
			.and_then(|x| {
				let mut x = unsafe {
					std::mem::transmute::<JsChanges<'static, 'static>, JsChanges<'alloc, 'data>>(x)
				};
				x.set_alloc(alloc)?;
				Ok(x)
			})
	}

	fn put_changes<'alloc: 'data, 'data>(
		&'data self,
		mut changes: JsChanges<'alloc, 'data>,
	) -> Result<(), RewriterError> {
		if !changes.empty() {
			return Err(RewriterError::Leftover);
		}

		let mut slot = self
			.changes
			.try_borrow_mut()
			.map_err(|_| RewriterError::AlreadyRewriting)?;

		if slot.is_some() {
			Err(RewriterError::NotRewriting)
		} else {
			changes.take_alloc()?;

			let changes = unsafe {
				std::mem::transmute::<JsChanges<'alloc, 'data>, JsChanges<'static, 'static>>(
					changes,
				)
			};

			slot.replace(changes);

			Ok(())
		}
	}

	pub fn new() -> Self {
		Self {
			changes: RefCell::new(Some(JsChanges::new())),
		}
	}

	pub fn rewrite<'alloc: 'data, 'data, E: UrlRewriter>(
		&'data self,
		alloc: &'alloc Allocator,
		js: &'data str,
		config: &'data Config,
		flags: Flags,
		rewriter: &E,
	) -> Result<RewriteResult<'alloc>, RewriterError> {
		let source_type = SourceType::unambiguous()
			.with_javascript(true)
			.with_module(flags.is_module)
			.with_standard(true);
		let parsed = Parser::new(alloc, js, source_type)
			.with_options(ParseOptions {
				allow_v8_intrinsics: true,
				allow_return_outside_function: true,
				..Default::default()
			})
			.parse();

		if parsed.panicked {
			use std::fmt::Write;

			let mut errors = String::new();
			for error in parsed.errors {
				writeln!(errors, "{error}")?;
			}
			return Err(RewriterError::OxcPanicked(errors));
		}

		let jschanges = self.take_changes(alloc)?;

		let mut visitor = Visitor {
			alloc,
			jschanges,
			error: None,

			config,
			rewriter,
			flags,
		};
		visitor.visit_program(&parsed.program);
		let mut jschanges = visitor.jschanges;
		let flags = visitor.flags;

		let changed = match visitor.error {
			Some(error) => Err(RewriterError::Url(error)),
			None => jschanges.perform(js, config, &flags),
		};
		if changed.is_err() {
			jschanges.clear();
		}

		self.put_changes(jschanges)?;
		let changed = changed?;

		let js: Vec<'alloc, u8> = changed.source;
		let sourcemap: Vec<'alloc, u8> = changed.map;

		Ok(RewriteResult {
			js,
			sourcemap,
			errors: parsed.errors,
			flags,
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use oxc::allocator::StringBuilder;

	struct PrefixUrls;

	impl UrlRewriter for PrefixUrls {
		fn rewrite(
			&self,
			_cfg: &Config,
			_flags: &Flags,
			url: &str,
			builder: &mut StringBuilder,
			_module: bool,
		) -> Result<(), Box<dyn std::error::Error + Sync + Send>> {
			if url.contains("fail") {
				return Err("refused".into());
			}
			builder.push_str("/p/");
			builder.push_str(url);
			Ok(())
		}
	}

	fn config() -> Config {
		Config {
			prefix: String::new(),
			wrapfn: "$wrap".into(),
			wrappropertybase: "$p__".into(),
			wrappropertyfn: "$prop".into(),
			cleanrestfn: "$clean".into(),
			importfn: "$import".into(),
			rewritefn: "$rewrite".into(),
			wrappostmessagefn: "$pm".into(),
			metafn: "$meta".into(),
			pushsourcemapfn: "$map".into(),
			trysetfn: "$tryset".into(),
			errfn: "$err".into(),
			setrealmfn: "$realm".into(),
			templocid: "$loc".into(),
			tempunusedid: "$unused".into(),
		}
	}

	fn flags(is_module: bool) -> Flags {
		Flags {
			base: "https://site.test/".into(),
			sourcetag: "tag".into(),
			is_module,
			capture_errors: false,
			scramitize: false,
			do_sourcemaps: false,
			disable_computed_wrap: false,
			destructure_rewrites: true,
		}
	}

	fn rewrite(rewriter: &Rewriter, js: &str, is_module: bool) -> Result<String, RewriterError> {
		let alloc = Allocator::default();
		let config = config();
		let out = rewriter.rewrite(&alloc, js, &config, flags(is_module), &PrefixUrls)?;
		Ok(String::from_utf8(out.js.to_vec()).unwrap())
	}

	#[test]
	fn destructuring_targets_are_rewritten() {
		let rewriter = Rewriter::new();
		for (js, expected) in [
			("({...a.b} = {}); top.x", "$wrap(top).x"),
			("({ a: top.location } = { a: 'x' });", "$wrap(top).$p__location"),
			("({ a: w.top } = {});", "w.$p__top"),
			("({ a: o[k] } = {});", "o[$prop((k))]"),
			("[top.location] = ['x'];", "$wrap(top).$p__location"),
			("[w.location = 'd'] = [];", "[w.$p__location = 'd']"),
			("[...top.location] = 'x';", "$wrap(top).$p__location"),
			("for ([top.location] of [['x']]);", "$wrap(top).$p__location"),
			("({ a: (top.x, b).c } = {});", "$wrap(top).x"),
			("[(eval('1'), b).c] = [1];", "$rewrite('1')"),
			("({ [top.x]: q } = {});", "$wrap(top).x"),
			("var { [parent.y]: r } = {};", "$wrap(parent).y"),
			("var [a = top] = [];", "$wrap(top)"),
			("function f([a = parent.location]) {}", "$wrap(parent).$p__location"),
			("function f(...[a = top]) {}", "$wrap(top)"),
			("let [{ b = eval }] = [{}];", "$wrap(eval)"),
			("var { location = top } = {};", "$wrap(top)"),
			("const [...[s = top]] = [];", "$wrap(top)"),
			("try {} catch ([e = top]) {}", "$wrap(top)"),
			("for (const [k = top] of []);", "$wrap(top)"),
			("var [location] = ['x'];", "[$loc]"),
			("new top['Function']('x')();", "new ($wrap(top)['Function'])"),
			("new (top)[k]();", "$wrap(top)"),
		] {
			let out = rewrite(&rewriter, js, false).unwrap();
			assert!(out.contains(expected), "{js} -> {out}");
		}
		let out = rewrite(&rewriter, "class A { #f; m() { (location = 'x', this).#f = 1; for ((top.y, this).#f of []); } }", false).unwrap();
		assert!(out.contains("$tryset(location"), "{out}");
		assert!(out.contains("$wrap(top).y"), "{out}");
	}

	#[test]
	fn failed_rewrites_leave_the_rewriter_reusable() {
		let rewriter = Rewriter::new();
		assert!(matches!(
			rewrite(&rewriter, "import x from './fail.js'; top.x", true),
			Err(RewriterError::Url(_))
		));
		let out = rewrite(&rewriter, "top.x", false).unwrap();
		assert_eq!(out, "$wrap(top).x");
		let out = rewrite(&rewriter, "import x from './ok.js'", true).unwrap();
		assert!(out.contains("/p/./ok.js"), "{out}");
	}
}
