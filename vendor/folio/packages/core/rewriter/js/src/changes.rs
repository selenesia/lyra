use std::{cmp::Ordering, fmt::Write as _};

use oxc::{
	allocator::{Allocator, StringBuilder},
	ast::ast::AssignmentOperator,
	span::{Atom, Span},
};
use transform::{
	TransformResult, Transformer,
	transform::{Transform, TransformLL},
	transforms,
};

use crate::{
	RewriterError,
	cfg::{Config, Flags},
	rewrite::Rewrite,
};

macro_rules! change {
    ($span:expr, $($ty:tt)*) => {
		$crate::changes::JsChange::new($span, $crate::changes::JsChangeType::$($ty)*)
    };
}
pub(crate) use change;

#[cfg(test)]
mod tests {
	use super::*;
	use transform::transform::TransformElement;

	#[test]
	fn configured_hooks() {
		let cfg = Config {
			prefix: String::new(),
			wrapfn: String::new(),
			wrappropertybase: String::new(),
			wrappropertyfn: String::new(),
			cleanrestfn: String::new(),
			importfn: String::new(),
			rewritefn: String::new(),
			wrappostmessagefn: String::new(),
			metafn: String::new(),
			pushsourcemapfn: String::new(),
			trysetfn: String::new(),
			errfn: "x123".into(),
			setrealmfn: "x456".into(),
			templocid: String::new(),
			tempunusedid: String::new(),
		};
		let flags = Flags {
			base: String::new(),
			sourcetag: String::new(),
			is_module: false,
			capture_errors: true,
			scramitize: false,
			do_sourcemaps: false,
			disable_computed_wrap: false,
			destructure_rewrites: false,
		};
		for (ty, expected) in [
			(JsChangeType::ScramErrFn { ident: Atom::from("e") }, "x123(e);"),
			(JsChangeType::SetRealmFn, "x456({})."),
		] {
			let alloc = Allocator::default();
			let change = JsChange::new(Span::new(0, 0), ty)
				.into_low_level(&(&cfg, &flags, &alloc), 0);
			let source: String = change.change.iter().map(|part| match part {
				TransformElement::Str(value) => (*value).to_owned(),
				TransformElement::U32(value) => value.to_string(),
			}).collect();
			assert_eq!(source, expected);
		}
	}
}

#[derive(Debug, PartialEq, Eq)]
pub enum JsChangeType<'alloc: 'data, 'data> {
	WrapFnLeft {
		enclose: bool,
	},
	WrapFnRight {
		enclose: bool,
	},

	WrapPropertyLeft,
	WrapPropertyRight,
	RewriteProperty {
		ident: Atom<'data>,
	},
	RebindProperty {
		ident: Atom<'data>,
		tempvar: bool,
	},
	TempVar,

	WrapObjectAssignmentLeft {
		restids: Vec<Atom<'data>>,
		location_assigned: bool,
	},

	WrapPostMessageLeft,

	ScramErrFn {
		ident: Atom<'data>,
	},
	ScramitizeFn,
	EvalRewriteFn,
	ShorthandObj {
		ident: Atom<'data>,
	},
	SourceTag,

	ImportFn,
	MetaFn,
	AssignmentLeft {
		name: Atom<'data>,
		op: AssignmentOperator,
	},

	SetRealmFn,
	OpeningParen,
	ClosingParen {
		semi: bool,
		replace: bool,
	},
	ClosingBrace {
		semi: bool,
		replace: bool,
	},

	Replace {
		text: &'alloc str,
	},
	Delete,
	CleanFunction {
		restids: Vec<Atom<'data>>,
		expression: bool,
		location_assigned: bool,
		wrap: bool,
		declare_local_location: bool,
	},
	CleanVariableDeclaration {
		restids: Vec<Atom<'data>>,
		location_assigned: bool,
		declare_local_location: bool,
	},
}

#[derive(Debug, PartialEq, Eq)]
pub struct JsChange<'alloc: 'data, 'data> {
	pub span: Span,
	pub ty: JsChangeType<'alloc, 'data>,
}

impl<'alloc: 'data, 'data> JsChange<'alloc, 'data> {
	pub fn new(span: Span, ty: JsChangeType<'alloc, 'data>) -> Self {
		Self { span, ty }
	}
}

impl<'alloc: 'data, 'data> Transform<'data> for JsChange<'alloc, 'data> {
	type ToLowLevelData = (&'data Config, &'data Flags, &'data Allocator);

	fn span(&self) -> Span {
		self.span
	}

	#[allow(clippy::too_many_lines)]
	fn into_low_level(
		self,
		(cfg, flags, alloc): &Self::ToLowLevelData,
		offset: i32,
	) -> TransformLL<'data> {
		use JsChangeType as Ty;
		use TransformLL as LL;
		match self.ty {
			Ty::WrapFnLeft { enclose } => LL::insert(if enclose {
				transforms!["(", &cfg.wrapfn, "("]
			} else {
				transforms![&cfg.wrapfn, "("]
			}),
			Ty::WrapFnRight { enclose } => LL::insert(if enclose {
				transforms!["))"]
			} else {
				transforms![")"]
			}),
			Ty::WrapPropertyLeft => LL::insert(transforms![&cfg.wrappropertyfn, "(("]),
			Ty::WrapPropertyRight => LL::insert(transforms!["))"]),
			Ty::RewriteProperty { ident } => LL::replace(transforms![&cfg.wrappropertybase, ident]),
			Ty::RebindProperty { ident, tempvar } => {
				if tempvar {
					LL::replace(transforms![
						&cfg.wrappropertybase,
						ident,
						":",
						&cfg.templocid
					])
				} else {
					LL::replace(transforms![&cfg.wrappropertybase, ident, ":", ident])
				}
			}
			Ty::TempVar => LL::replace(transforms![&cfg.templocid]),
			Ty::WrapObjectAssignmentLeft {
				restids,
				location_assigned,
			} => {
				let mut steps = StringBuilder::new_in(alloc);
				for id in restids {
					let _ = write!(steps, "{}({}),", cfg.cleanrestfn, id.as_str());
				}
				if location_assigned {
					let _ = write!(
						steps,
						"{}(location,\"=\",{})||(location={}),",
						cfg.trysetfn, cfg.templocid, cfg.templocid
					);
				}
				let steps: &'data str = steps.into_str();
				LL::insert(transforms!["((t)=>(", &steps, "t))("])
			}
			Ty::CleanFunction {
				restids,
				expression,
				location_assigned,
				wrap,
				declare_local_location,
			} => {
				let mut steps = StringBuilder::new_in(alloc);

				if expression {
					for id in restids {
						let _ = write!(steps, "{}({}),", cfg.cleanrestfn, id.as_str());
					}
					if location_assigned {
						let _ = write!(
							steps,
							"{}(location,\"=\",{})||(location={}),",
							cfg.trysetfn, cfg.templocid, cfg.templocid
						);
					}
					let steps: &'data str = steps.into_str();
					LL::insert(transforms!["(", &steps])
				} else {
					if declare_local_location {
						steps.push_str("var location;");
					}
					for id in restids {
						let _ = write!(steps, "{}({});", cfg.cleanrestfn, id.as_str());
					}
					if location_assigned {
						let _ = write!(
							steps,
							"{}(location,\"=\",{})||(location={});",
							cfg.trysetfn, cfg.templocid, cfg.templocid
						);
					}
					let steps: &'data str = steps.into_str();
					if wrap {
						LL::insert(transforms!["{", &steps])
					} else {
						LL::insert(transforms![";", &steps])
					}
				}
			}
			Ty::CleanVariableDeclaration {
				restids,
				location_assigned,
				declare_local_location,
			} => {
				let mut steps = StringBuilder::new_in(alloc);
				for id in restids {
					let _ = write!(steps, "{}({}),", cfg.cleanrestfn, id.as_str());
				}
				if location_assigned {
					let _ = write!(
						steps,
						"{}(location,\"=\",{})||(location={}),",
						cfg.trysetfn, cfg.templocid, cfg.templocid
					);
				}
				let steps: &'data str = steps.into_str();
				if declare_local_location {
					LL::insert(transforms![
						",",
						&cfg.tempunusedid,
						"=(",
						&steps,
						"0),location"
					])
				} else {
					LL::insert(transforms![",", &cfg.tempunusedid, "=(", &steps, "0)"])
				}
			}
			Ty::WrapPostMessageLeft => LL::insert(transforms![&cfg.wrappostmessagefn, "("]),
			Ty::ScramErrFn { ident } => LL::insert(transforms![&cfg.errfn, "(", ident, ");"]),
			Ty::ScramitizeFn => LL::insert(transforms![" $scramitize("]),
			Ty::EvalRewriteFn => LL::insert(transforms![&cfg.rewritefn, "("]),
			Ty::ShorthandObj { ident } => {
				LL::insert(transforms![":", &cfg.wrapfn, "(", ident, ")"])
			}
			Ty::SourceTag => LL::insert(transforms![
				"/*scramtag ",
				self.span.start.wrapping_add_signed(offset),
				" ",
				&flags.sourcetag,
				"*/"
			]),
			Ty::ImportFn => LL::replace(transforms![&cfg.importfn, "(\"", &flags.base, "\","]),
			Ty::MetaFn => LL::replace(transforms![
				&cfg.metafn,
				"(import.meta,\"",
				&flags.base,
				"\")"
			]),
			Ty::SetRealmFn => LL::replace(transforms![&cfg.setrealmfn, "({})."]),
			Ty::AssignmentLeft { name, op } => LL::replace(transforms![
				"((t)=>",
				&cfg.trysetfn,
				"(",
				name,
				",\"",
				op,
				"\",t)||(",
				name,
				op,
				"t))("
			]),
			Ty::OpeningParen => LL::insert(transforms!["("]),
			Ty::ClosingParen { semi, replace } => {
				let vec = if semi {
					transforms![");"]
				} else {
					transforms![")"]
				};

				if replace {
					LL::replace(vec)
				} else {
					LL::insert(vec)
				}
			}
			Ty::ClosingBrace { semi, replace } => {
				let vec = if semi {
					transforms!["};"]
				} else {
					transforms!["}"]
				};

				if replace {
					LL::replace(vec)
				} else {
					LL::insert(vec)
				}
			}
			Ty::Replace { text } => LL::replace(transforms![text]),
			Ty::Delete => LL::replace(transforms![]),
		}
	}
}

impl PartialOrd for JsChange<'_, '_> {
	fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
		Some(self.cmp(other))
	}
}

impl Ord for JsChange<'_, '_> {
	fn cmp(&self, other: &Self) -> std::cmp::Ordering {
		use JsChangeType as Ty;

		match self.span.start.cmp(&other.span.start) {
			Ordering::Equal => match (&self.ty, &other.ty) {
				(Ty::CleanFunction { .. } | Ty::ScramErrFn { .. }, _) => Ordering::Less,
				(_, Ty::ScramErrFn { .. }) => Ordering::Greater,
				(Ty::WrapFnRight { .. }, _) => Ordering::Less,
				(_, Ty::WrapFnRight { .. }) => Ordering::Greater,
				_ => Ordering::Equal,
			},
			x => x,
		}
	}
}

pub(crate) struct JsChanges<'alloc: 'data, 'data> {
	inner: Transformer<'alloc, 'data, JsChange<'alloc, 'data>>,
}

impl<'alloc: 'data, 'data> JsChanges<'alloc, 'data> {
	#[inline]
	pub fn new() -> Self {
		Self {
			inner: Transformer::new(),
		}
	}

	#[inline]
	pub fn add(&mut self, rewrite: Rewrite<'alloc, 'data>) {
		self.inner.add(rewrite.into_inner());
	}

	#[inline]
	pub fn set_alloc(&mut self, alloc: &'alloc Allocator) -> Result<(), RewriterError> {
		Ok(self.inner.set_alloc(alloc)?)
	}

	#[inline]
	pub fn take_alloc(&mut self) -> Result<(), RewriterError> {
		Ok(self.inner.take_alloc()?)
	}

	#[inline]
	pub fn empty(&self) -> bool {
		self.inner.empty()
	}

	#[inline]
	pub fn clear(&mut self) {
		self.inner.clear();
	}

	#[inline]
	pub fn perform(
		&mut self,
		js: &'data str,
		cfg: &'data Config,
		flags: &'data Flags,
	) -> Result<TransformResult<'alloc>, RewriterError> {
		let alloc = self.inner.get_alloc()?;
		Ok(self.inner.perform(js, &(cfg, flags, alloc), true)?)
	}
}
