use std::error::Error;

use coverage_macro::coverage_checked;
use oxc::{
	allocator::{Allocator, StringBuilder},
	ast::ast::{
		AssignmentExpression, AssignmentOperator, AssignmentTarget, AssignmentTargetMaybeDefault,
		AssignmentTargetProperty, BinaryOperator, BindingPattern, BindingPatternKind, CallExpression,
		ComputedMemberExpression, DebuggerStatement, ExportAllDeclaration, ExportNamedDeclaration,
		Expression, ForStatement, ForStatementInit, ForStatementLeft, FunctionBody,
		IdentifierReference, ImportDeclaration, ImportExpression, LogicalOperator, MemberExpression,
		MetaProperty,
		NewExpression, ObjectAssignmentTarget, ObjectExpression, ObjectPropertyKind, PropertyKey,
		SimpleAssignmentTarget, Statement, StringLiteral, UnaryExpression, UnaryOperator,
		UpdateExpression, VariableDeclaration, VariableDeclarationKind,
	},
	ast_visit::{Visit, walk},
	span::{Atom, GetSpan, Span},
};

use crate::{
	cfg::{Config, Flags, UrlRewriter},
	changes::JsChanges,
	rewrite::rewrite,
};

#[allow(unused)]
macro_rules! audit_skip {
	($($t:tt)*) => {};
}
#[allow(unused)]
macro_rules! skip_field {
	($($t:tt)*) => {};
}

const UNSAFE_GLOBALS: &[&str] = &["parent", "top", "location", "eval"];

fn never_string(expression: &Expression) -> bool {
	match expression {
		Expression::NumericLiteral(_)
		| Expression::BigIntLiteral(_)
		| Expression::BooleanLiteral(_)
		| Expression::NullLiteral(_)
		| Expression::UpdateExpression(_)
		| Expression::PrivateInExpression(_) => true,
		Expression::UnaryExpression(unary) => unary.operator != UnaryOperator::Typeof,
		Expression::BinaryExpression(binary) => {
			binary.operator != BinaryOperator::Addition
				|| (never_string(&binary.left) && never_string(&binary.right))
		}
		Expression::AssignmentExpression(assignment) => match assignment.operator {
			AssignmentOperator::Assign => never_string(&assignment.right),
			AssignmentOperator::Addition
			| AssignmentOperator::LogicalOr
			| AssignmentOperator::LogicalAnd
			| AssignmentOperator::LogicalNullish => false,
			_ => true,
		},
		Expression::ParenthesizedExpression(inner) => never_string(&inner.expression),
		Expression::SequenceExpression(sequence) => {
			sequence.expressions.last().is_some_and(never_string)
		}
		Expression::ConditionalExpression(conditional) => {
			never_string(&conditional.consequent) && never_string(&conditional.alternate)
		}
		Expression::LogicalExpression(logical) => {
			never_string(&logical.left) && never_string(&logical.right)
		}
		_ => false,
	}
}

fn unsafe_global_edge(text: &str, start: bool) -> bool {
	UNSAFE_GLOBALS.iter().any(|name| {
		if start {
			name.starts_with(text)
		} else {
			name.ends_with(text)
		}
	})
}

fn string_edge_never_unsafe(expression: &Expression, start: bool) -> bool {
	if never_string(expression) {
		return true;
	}
	match expression {
		Expression::StringLiteral(literal) => !unsafe_global_edge(&literal.value, start),
		Expression::TemplateLiteral(template) => {
			let quasi = if start {
				template.quasis.first()
			} else {
				template.quasis.last()
			};
			quasi
				.and_then(|quasi| quasi.value.cooked.as_ref())
				.is_some_and(|text| !unsafe_global_edge(text, start))
		}
		Expression::RegExpLiteral(_) => start,
		Expression::UnaryExpression(_) => true,
		Expression::BinaryExpression(binary) => {
			string_edge_never_unsafe(if start { &binary.left } else { &binary.right }, start)
		}
		Expression::AssignmentExpression(assignment) => {
			assignment.operator == AssignmentOperator::Assign
				&& string_edge_never_unsafe(&assignment.right, start)
		}
		Expression::ParenthesizedExpression(inner) => {
			string_edge_never_unsafe(&inner.expression, start)
		}
		Expression::SequenceExpression(sequence) => sequence
			.expressions
			.last()
			.is_some_and(|last| string_edge_never_unsafe(last, start)),
		Expression::ConditionalExpression(conditional) => {
			string_edge_never_unsafe(&conditional.consequent, start)
				&& string_edge_never_unsafe(&conditional.alternate, start)
		}
		Expression::LogicalExpression(logical) => {
			string_edge_never_unsafe(&logical.left, start)
				&& string_edge_never_unsafe(&logical.right, start)
		}
		_ => false,
	}
}

fn key_never_names_unsafe_global(expression: &Expression) -> bool {
	match expression {
		Expression::StringLiteral(literal) => !UNSAFE_GLOBALS.contains(&literal.value.as_str()),
		Expression::TemplateLiteral(template) if template.expressions.is_empty() => template
			.quasis
			.first()
			.and_then(|quasi| quasi.value.cooked.as_ref())
			.is_some_and(|text| !UNSAFE_GLOBALS.contains(&text.as_str())),
		Expression::RegExpLiteral(_) => true,
		Expression::AssignmentExpression(assignment)
			if assignment.operator == AssignmentOperator::Assign =>
		{
			key_never_names_unsafe_global(&assignment.right)
		}
		Expression::ParenthesizedExpression(inner) => {
			key_never_names_unsafe_global(&inner.expression)
		}
		Expression::SequenceExpression(sequence) => sequence
			.expressions
			.last()
			.is_some_and(key_never_names_unsafe_global),
		Expression::ConditionalExpression(conditional) => {
			key_never_names_unsafe_global(&conditional.consequent)
				&& key_never_names_unsafe_global(&conditional.alternate)
		}
		Expression::LogicalExpression(logical) => {
			key_never_names_unsafe_global(&logical.right)
				&& (logical.operator == LogicalOperator::And
					|| key_never_names_unsafe_global(&logical.left))
		}
		_ => {
			string_edge_never_unsafe(expression, true) || string_edge_never_unsafe(expression, false)
		}
	}
}

pub struct Visitor<'alloc, 'data, E>
where
	E: UrlRewriter,
{
	pub alloc: &'alloc Allocator,
	pub jschanges: JsChanges<'alloc, 'data>,
	pub error: Option<Box<dyn Error + Sync + Send>>,

	pub config: &'data Config,
	pub rewriter: &'data E,
	pub flags: Flags,
}

impl<'data, E> Visitor<'_, 'data, E>
where
	E: UrlRewriter,
{
	fn rewrite_url(&mut self, url: &StringLiteral<'data>, module: bool) {
		let mut builder = StringBuilder::from_str_in(&self.config.prefix, self.alloc);
		if self.error.is_some() {
			builder.push_str("__URL_REWRITER_ALREADY_ERRORED__");
		} else if let Err(err) =
			self.rewriter
				.rewrite(self.config, &self.flags, &url.value, &mut builder, module)
		{
			self.error.replace(err);
			builder.push_str("__URL_REWRITER_ERROR__");
		}
		let text = builder.into_str();

		self.jschanges
			.add(rewrite!(url.span.shrink(1), Replace { text }));
	}

	fn rewrite_module_specifier(&mut self, source: &StringLiteral<'data>) {
		let specifier = source.value.as_str();
		if specifier.contains(':') || specifier.starts_with('/') || specifier.starts_with('.') {
			self.rewrite_url(source, true);
		}
	}

	fn handle_computed_member_expression(&mut self, it: &ComputedMemberExpression<'data>) {
		if self.flags.disable_computed_wrap {
			return;
		}
		if !key_never_names_unsafe_global(&it.expression) {
			self.jschanges
				.add(rewrite!(it.expression.span(), WrapProperty,));
		}
	}

	fn handle_destructured_target(
		&mut self,
		target: &AssignmentTarget<'data>,
		restids: &mut Vec<Atom<'data>>,
		location_assigned: &mut bool,
	) {
		match target {
			AssignmentTarget::AssignmentTargetIdentifier(i) => {
				if i.name == "location" {
					self.jschanges.add(rewrite!(i.span, TempVar));
					*location_assigned = true;
				}
			}
			AssignmentTarget::StaticMemberExpression(_)
			| AssignmentTarget::ComputedMemberExpression(_) => {
				self.handle_assignment_target_member(target);
			}
			AssignmentTarget::PrivateFieldExpression(p) => {
				walk::walk_expression(self, &p.object);
			}
			AssignmentTarget::ObjectAssignmentTarget(o) => {
				self.recurse_object_assignment_target(o, restids, location_assigned);
			}
			AssignmentTarget::ArrayAssignmentTarget(a) => {
				self.recurse_array_assignment_target(a, restids, location_assigned);
			}
			_ => walk::walk_assignment_target(self, target),
		}
	}

	fn handle_destructured_key(&mut self, key: &PropertyKey<'data>) {
		match key {
			PropertyKey::StaticIdentifier(_)
			| PropertyKey::StringLiteral(_)
			| PropertyKey::NumericLiteral(_)
			| PropertyKey::RegExpLiteral(_)
			| PropertyKey::BigIntLiteral(_)
			| PropertyKey::PrivateIdentifier(_) => {}
			_ => {
				self.jschanges.add(rewrite!(key.span(), WrapProperty));
				if let Some(expression) = key.as_expression() {
					walk::walk_expression(self, expression);
				}
			}
		}
	}

	fn recurse_object_assignment_target(
		&mut self,
		s: &ObjectAssignmentTarget<'data>,
		restids: &mut Vec<Atom<'data>>,
		location_assigned: &mut bool,
	) {
		if let Some(r) = &s.rest {
			match &r.target {
				AssignmentTarget::AssignmentTargetIdentifier(i) => {
					if i.name == "location" {
						self.jschanges.add(rewrite!(i.span, TempVar));
						restids.push(self.alloc.alloc_str(&self.config.templocid).into());
						*location_assigned = true;
					} else {
						restids.push(i.name);
					}
				}
				target => self.handle_destructured_target(target, restids, location_assigned),
			}
		}
		for prop in &s.properties {
			match prop {
				AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
					if UNSAFE_GLOBALS.contains(&p.binding.name.as_str()) {
						let mut tempvar = false;
						if p.binding.name == "location" {
							tempvar = true;
							*location_assigned = true;
						}
						self.jschanges.add(rewrite!(
							p.binding.span(),
							RebindProperty {
								ident: p.binding.name,
								tempvar,
							}
						));
					}

					if let Some(d) = &p.init {
						walk::walk_expression(self, d);
					}
				}
				AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
					match &p.name {
						PropertyKey::StaticIdentifier(id) => {
							if UNSAFE_GLOBALS.contains(&id.name.as_str()) {
								self.jschanges.add(rewrite!(
									p.name.span(),
									RewriteProperty { ident: id.name }
								));
							}
						}
						PropertyKey::StringLiteral(s) => {
							if UNSAFE_GLOBALS.contains(&s.value.as_str()) {
								self.jschanges.add(rewrite!(
									s.span.shrink(1),
									RewriteProperty { ident: s.value }
								));
							}
						}
						key => self.handle_destructured_key(key),
					}

					match &p.binding {
						AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => {
							walk::walk_expression(self, &d.init);
							self.handle_destructured_target(&d.binding, restids, location_assigned);
						}
						binding => {
							if let Some(target) = binding.as_assignment_target() {
								self.handle_destructured_target(target, restids, location_assigned);
							}
						}
					}
				}
			}
		}
	}

	fn recurse_array_assignment_target(
		&mut self,
		s: &oxc::ast::ast::ArrayAssignmentTarget<'data>,
		restids: &mut Vec<Atom<'data>>,
		location_assigned: &mut bool,
	) {
		for elem in (&s.elements).into_iter().flatten() {
			match elem {
				AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(p) => {
					self.handle_destructured_target(&p.binding, restids, location_assigned);
					walk::walk_expression(self, &p.init);
				}
				element => {
					if let Some(target) = element.as_assignment_target() {
						self.handle_destructured_target(target, restids, location_assigned);
					}
				}
			}
		}
		if let Some(r) = &s.rest {
			self.handle_destructured_target(&r.target, restids, location_assigned);
		}
	}

	fn recurse_binding_pattern(
		&mut self,
		it: &BindingPattern<'data>,
		restids: &mut Vec<Atom<'data>>,
		no_shadow: bool,
		location_assigned: &mut bool,
	) {
		match &it.kind {
			BindingPatternKind::BindingIdentifier(p) => {
				if no_shadow && p.name == "location" {
					self.jschanges.add(rewrite!(p.span, TempVar));
					*location_assigned = true;
				}
			}
			BindingPatternKind::AssignmentPattern(p) => {
				self.recurse_binding_pattern(&p.left, restids, no_shadow, location_assigned);
				walk::walk_expression(self, &p.right);
			}
			BindingPatternKind::ObjectPattern(p) => {
				for prop in &p.properties {
					match &prop.key {
						PropertyKey::StaticIdentifier(id) => {
							if UNSAFE_GLOBALS.contains(&id.name.as_str()) {
								if prop.shorthand {
									let mut tempvar = false;
									if no_shadow && id.name == "location" {
										tempvar = true;
										*location_assigned = true;
									}
									self.jschanges.add(rewrite!(
										id.span(),
										RebindProperty {
											ident: id.name,
											tempvar
										}
									));

									if let BindingPatternKind::AssignmentPattern(d) = &prop.value.kind {
										walk::walk_expression(self, &d.right);
									}
									continue;
								}
								if no_shadow && id.name == "location" {
									self.jschanges.add(rewrite!(
										id.span(),
										RewriteProperty {
											ident: self
												.alloc
												.alloc_str(&self.config.templocid)
												.into()
										}
									));
									*location_assigned = true;
								} else {
									self.jschanges.add(rewrite!(
										id.span(),
										RewriteProperty { ident: id.name }
									));
								}
							}
						}
						PropertyKey::StringLiteral(id) => {
							if UNSAFE_GLOBALS.contains(&id.value.as_str()) {
								self.jschanges.add(rewrite!(
									id.span.shrink(1),
									RewriteProperty { ident: id.value }
								));
							}
						}
						key => self.handle_destructured_key(key),
					}
					self.recurse_binding_pattern(
						&prop.value,
						restids,
						no_shadow,
						location_assigned,
					);
				}

				if let Some(r) = &p.rest {
					match &r.argument.kind {
						BindingPatternKind::BindingIdentifier(i) => {
							if no_shadow && i.name == "location" {
								self.jschanges.add(rewrite!(i.span, TempVar));
								restids.push(self.alloc.alloc_str(&self.config.templocid).into());
								*location_assigned = true;
							} else {
								restids.push(i.name);
							}
						}
						_ => self.recurse_binding_pattern(
							&r.argument,
							restids,
							no_shadow,
							location_assigned,
						),
					}
				}
			}
			BindingPatternKind::ArrayPattern(p) => {
				for element in (&p.elements).into_iter().flatten() {
					self.recurse_binding_pattern(element, restids, no_shadow, location_assigned);
				}
				if let Some(r) = &p.rest {
					self.recurse_binding_pattern(
						&r.argument,
						restids,
						no_shadow,
						location_assigned,
					);
				}
			}
		}
	}

	fn handle_var_declarator(
		&mut self,
		v: &VariableDeclaration<'data>,
		restids: &mut Vec<Atom<'data>>,
		location_assigned: &mut bool,
	) {
		let no_shadow = matches!(v.kind, VariableDeclarationKind::Var);
		for dec in &v.declarations {
			if let Some(ini) = &dec.init {
				walk::walk_expression(self, ini);
			}
			self.recurse_binding_pattern(&dec.id, restids, no_shadow, location_assigned);
		}
	}

	fn handle_assignment_target_member(&mut self, target: &AssignmentTarget<'data>) {
		match target {
			AssignmentTarget::StaticMemberExpression(s) => {
				if UNSAFE_GLOBALS.contains(&s.property.name.as_str()) {
					self.jschanges.add(rewrite!(
						s.property.span(),
						RewriteProperty {
							ident: s.property.name
						}
					));
				}

				walk::walk_expression(self, &s.object);
			}
			AssignmentTarget::ComputedMemberExpression(s) => {
				self.handle_computed_member_expression(s);
				walk::walk_expression(self, &s.object);
				walk::walk_expression(self, &s.expression);
			}
			_ => {}
		}
	}

	fn handle_for_of_in(
		&mut self,
		left: &ForStatementLeft<'data>,
		right: &Expression<'data>,
		body: &Statement<'data>,
	) {
		let mut restids: Vec<Atom<'data>> = Vec::new();
		let mut location_assigned: bool = false;
		let declare_local_location: bool;
		if let ForStatementLeft::VariableDeclaration(v) = &left {
			self.handle_var_declarator(v, &mut restids, &mut location_assigned);
			declare_local_location = location_assigned;
		} else {
			if let Some(target) = left.as_assignment_target() {
				self.handle_destructured_target(target, &mut restids, &mut location_assigned);
			}
			declare_local_location = false;
		}

		if location_assigned || !restids.is_empty() {
			match &body {
				Statement::BlockStatement(b) => {
					self.jschanges.add(rewrite!(
						Span::new(b.span.start + 1, b.span.end - 1),
						CleanFunction {
							restids,
							location_assigned,
							expression: false,
							wrap: false,
							declare_local_location,
						}
					));
				}
				Statement::BreakStatement(_)
				| Statement::ContinueStatement(_)
				| Statement::EmptyStatement(_)
				| Statement::DebuggerStatement(_) => {}
				_ => {
					self.jschanges.add(rewrite!(
						body.span(),
						CleanFunction {
							restids,
							location_assigned,
							expression: false,
							wrap: true,
							declare_local_location,
						}
					));
				}
			}
		}
		walk::walk_expression(self, right);
		walk::walk_statement(self, body);
	}

	fn scramitize(&mut self, span: Span) {
		self.jschanges.add(rewrite!(span, Scramitize));
	}
}

impl<'data, E> Visit<'data> for Visitor<'_, 'data, E>
where
	E: UrlRewriter,
{
	#[coverage_checked(IdentifierReference)]
	fn visit_identifier_reference(&mut self, it: &IdentifierReference) {
		if UNSAFE_GLOBALS.contains(&it.name.as_str()) {
			self.jschanges
				.add(rewrite!(it.span, WrapFn { enclose: false }));
		}
	}

	#[coverage_checked(NewExpression)]
	fn visit_new_expression(&mut self, it: &NewExpression<'data>) {
		match &it.callee {
			Expression::StaticMemberExpression(_)
			| Expression::ComputedMemberExpression(_)
			| Expression::Identifier(_) => {
				self.jschanges.add(rewrite!(it.callee.span(), WrapNew));
				walk::walk_expression(self, &it.callee);
			}
			_ => {
				walk::walk_expression(self, &it.callee);
			}
		}
		walk::walk_arguments(self, &it.arguments);
	}

	#[coverage_checked(MemberExpression)]
	fn visit_member_expression(&mut self, it: &MemberExpression<'data>) {
		match &it {
			MemberExpression::StaticMemberExpression(s) => {
				if s.property.name == "postMessage" && !matches!(&s.object, Expression::Super(_)) {
					self.jschanges
						.add(rewrite!(s.object.span(), WrapPostMessage));

					walk::walk_expression(self, &s.object);
					return;
				}

				if UNSAFE_GLOBALS.contains(&s.property.name.as_str()) {
					self.jschanges.add(rewrite!(
						s.property.span(),
						RewriteProperty {
							ident: s.property.name
						}
					));
				}
			}
			MemberExpression::ComputedMemberExpression(s) => {
				if matches!(&s.expression, Expression::StringLiteral(key) if key.value == "postMessage")
					&& !matches!(&s.object, Expression::Super(_))
				{
					self.jschanges.add(rewrite!(s.object.span(), WrapPostMessage));
					walk::walk_expression(self, &s.object);
					return;
				}
				self.handle_computed_member_expression(s);
			}
			_ => {}
		}

		walk::walk_member_expression(self, it);
	}

	#[coverage_checked(DebuggerStatement)]
	fn visit_debugger_statement(&mut self, it: &DebuggerStatement) {
		self.jschanges.add(rewrite!(it.span, Delete));
	}

	#[coverage_checked(CallExpression)]
	fn visit_call_expression(&mut self, it: &CallExpression<'data>) {
		audit_skip!(
			it.callee,
			"top(0): none of the unsafe globals can be called as functions, other than eval which we handle above"
		);
		if let Expression::Identifier(s) = &it.callee {
			if s.name == "postMessage" {
				self.jschanges.add(rewrite!(s.span, WrapFn { enclose: false }));
			}
			if s.name == "eval" && !it.optional {
				self.jschanges.add(rewrite!(
					it.span,
					Eval {
						inner: Span::new(s.span.end + 1, it.span.end - 1),
					}
				));

				walk::walk_arguments(self, &it.arguments);
				return;
			}
		}
		if self.flags.scramitize {
			self.scramitize(it.span);
		}
		walk::walk_call_expression(self, it);
	}

	#[coverage_checked(ImportDeclaration)]
	fn visit_import_declaration(&mut self, it: &ImportDeclaration<'data>) {
		self.rewrite_module_specifier(&it.source);
		walk::walk_import_declaration(self, it);
	}
	#[coverage_checked(ImportExpression)]
	fn visit_import_expression(&mut self, it: &ImportExpression<'data>) {
		self.jschanges.add(rewrite!(
			Span::new(it.span.start, it.span.start + 7),
			ImportFn
		));
		walk::walk_import_expression(self, it);
	}

	#[coverage_checked(ExportAllDeclaration)]
	fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'data>) {
		self.rewrite_module_specifier(&it.source);
	}
	#[coverage_checked(ExportNamedDeclaration)]
	fn visit_export_named_declaration(&mut self, it: &ExportNamedDeclaration<'data>) {
		if let Some(source) = &it.source {
			self.rewrite_module_specifier(source);
		}
		if let Some(declaration) = &it.declaration {
			self.visit_declaration(declaration);
		}
		audit_skip!(
			it.specifiers,
			"export {x as y} is safe because you can only export locals"
		);
	}

	#[coverage_checked(TryStatement)]
	fn visit_try_statement(&mut self, it: &oxc::ast::ast::TryStatement<'data>) {
		if self.flags.capture_errors
			&& let Some(h) = &it.handler
			&& let Some(name) = &h.param
			&& let Some(ident) = name.pattern.get_identifier_name()
		{
			let start = h.body.span.start + 1;
			self.jschanges
				.add(rewrite!(Span::new(start, start), ScramErr { ident }));
		}

		if !self.flags.destructure_rewrites {
			walk::walk_try_statement(self, it);
			return;
		}

		if let Some(h) = &it.handler {
			if let Some(p) = &h.param {
				let mut restids: Vec<Atom<'data>> = Vec::new();
				let mut location_assigned: bool = false;

				self.recurse_binding_pattern(
					&p.pattern,
					&mut restids,
					false,
					&mut location_assigned,
				);
				if h.body.body.len() > 0 {
					self.jschanges.add(rewrite!(
						h.body.body[0].span(),
						CleanFunction {
							restids,
							expression: false,
							location_assigned,
							wrap: false,
							declare_local_location: false,
						}
					));
				}
			}
			walk::walk_block_statement(self, &h.body);
		}

		if let Some(f) = &it.finalizer {
			walk::walk_block_statement(self, f);
		}
		walk::walk_block_statement(self, &it.block);
	}

	#[coverage_checked(ObjectExpression)]
	fn visit_object_expression(&mut self, it: &ObjectExpression<'data>) {
		for prop in &it.properties {
			if let ObjectPropertyKind::ObjectProperty(p) = prop
				&& let Expression::Identifier(s) = &p.value
				&& UNSAFE_GLOBALS.contains(&s.name.as_str())
				&& p.shorthand
			{
				self.jschanges
					.add(rewrite!(s.span, ShorthandObj { name: s.name }));
				continue;
			}
			walk::walk_object_property_kind(self, prop);
		}

		audit_skip!(
			it.properties,
			"custom shorthand rewrite scans all properties before the normal object walker"
		);
	}

	#[coverage_checked(Function)]
	fn visit_function(
		&mut self,
		it: &oxc::ast::ast::Function<'data>,
		flags: oxc::syntax::scope::ScopeFlags,
	) {
		if !self.flags.destructure_rewrites {
			walk::walk_function(self, it, flags);
			return;
		}

		let mut restids: Vec<Atom<'data>> = Vec::new();
		let mut location_assigned: bool = false;
		for param in &it.params.items {
			self.recurse_binding_pattern(
				&param.pattern,
				&mut restids,
				false,
				&mut location_assigned,
			);
		}
		if let Some(rest) = &it.params.rest {
			self.recurse_binding_pattern(
				&rest.argument,
				&mut restids,
				false,
				&mut location_assigned,
			);
		}
		audit_skip!(
			it.params,
			"parameters are recursively visited with destructuring cleanup tracking"
		);

		if let Some(b) = &it.body {
			self.visit_function_body(b);
			if restids.len() > 0 || location_assigned {
				if let Some(stmt) = b.statements.get(0) {
					let span = stmt.span();
					self.jschanges.add(rewrite!(
						Span::new(span.start, span.start),
						CleanFunction {
							restids,
							expression: false,
							location_assigned,
							wrap: false,
							declare_local_location: false,
						}
					));
				}
			}
		}
	}

	#[coverage_checked(ArrowFunctionExpression)]
	fn visit_arrow_function_expression(
		&mut self,
		it: &oxc::ast::ast::ArrowFunctionExpression<'data>,
	) {
		if !self.flags.destructure_rewrites {
			walk::walk_arrow_function_expression(self, it);
			return;
		}

		let mut restids: Vec<Atom<'data>> = Vec::new();
		let mut location_assigned: bool = false;
		for param in &it.params.items {
			self.recurse_binding_pattern(
				&param.pattern,
				&mut restids,
				false,
				&mut location_assigned,
			);
		}
		if let Some(rest) = &it.params.rest {
			self.recurse_binding_pattern(
				&rest.argument,
				&mut restids,
				false,
				&mut location_assigned,
			);
		}
		audit_skip!(
			it.params,
			"parameters are recursively visited with destructuring cleanup tracking"
		);

		self.visit_function_body(&it.body);
		if let Some(stmt) = &it.body.statements.get(0) {
			self.jschanges.add(rewrite!(
				stmt.span(),
				CleanFunction {
					restids,
					expression: it.expression,
					location_assigned,
					wrap: false,
					declare_local_location: false,
				}
			));
		}
	}

	#[coverage_checked(ForStatement)]
	fn visit_for_statement(&mut self, it: &ForStatement<'data>) {
		if !self.flags.destructure_rewrites {
			walk::walk_for_statement(self, it);
			return;
		}

		let mut restids: Vec<Atom<'data>> = Vec::new();
		let mut location_assigned: bool = false;
		if let Some(i) = &it.init {
			if let ForStatementInit::VariableDeclaration(d) = &i {
				self.handle_var_declarator(d, &mut restids, &mut location_assigned);

				if location_assigned || restids.len() > 0 {
					let declare_local_location = location_assigned;
					self.jschanges.add(rewrite!(
						d.span,
						CleanVariableDeclaration {
							restids,
							location_assigned,
							declare_local_location,
						}
					));
				}
			} else {
				walk::walk_for_statement_init(self, i);
			}
		}

		if let Some(t) = &it.test {
			walk::walk_expression(self, t);
		}

		if let Some(t) = &it.update {
			walk::walk_expression(self, t);
		}

		walk::walk_statement(self, &it.body);
	}

	#[coverage_checked(ForOfStatement)]
	fn visit_for_of_statement(&mut self, it: &oxc::ast::ast::ForOfStatement<'data>) {
		audit_skip!(
			it.left,
			"loop left side is handled by handle_for_of_in with destructuring cleanup tracking"
		);
		self.handle_for_of_in(&it.left, &it.right, &it.body);
	}
	#[coverage_checked(ForInStatement)]
	fn visit_for_in_statement(&mut self, it: &oxc::ast::ast::ForInStatement<'data>) {
		audit_skip!(
			it.left,
			"loop left side is handled by handle_for_of_in with destructuring cleanup tracking"
		);
		self.handle_for_of_in(&it.left, &it.right, &it.body);
	}

	#[coverage_checked(FunctionBody)]
	fn visit_function_body(&mut self, it: &FunctionBody<'data>) {
		if self.flags.do_sourcemaps {
			self.jschanges
				.add(rewrite!(Span::new(it.span.start, it.span.start), SourceTag));
		}

		walk::walk_function_body(self, it);
	}

	#[coverage_checked(UnaryExpression)]
	fn visit_unary_expression(&mut self, it: &UnaryExpression<'data>) {
		if matches!(it.operator, UnaryOperator::Typeof) {
			match it.argument {
				Expression::Identifier(_) => {
					audit_skip!(
						it.argument,
						"safe, identifier tree cannot expand into an escape"
					);
					return;
				}
				_ => {
				}
			}
		}
		walk::walk_unary_expression(self, it);
	}

	#[coverage_checked(UpdateExpression)]
	fn visit_update_expression(&mut self, it: &UpdateExpression<'data>) {
		match it.argument {
			SimpleAssignmentTarget::AssignmentTargetIdentifier(_) => {
				audit_skip!(
					it.argument,
					"ident++ would need $wrap(ident)++ which is invalid syntax; arithmetic on location coerces to NaN and assigns the string back, which navigates only to a non-attacker-controlled URL"
				);
				return;
			}
			_ => {}
		}

		walk::walk_update_expression(self, it);
	}

	#[coverage_checked(MetaProperty)]
	fn visit_meta_property(&mut self, it: &MetaProperty<'data>) {
		if it.meta.name == "import" {
			self.jschanges.add(rewrite!(it.span, MetaFn));
		}
	}

	#[coverage_checked(VariableDeclaration)]
	fn visit_variable_declaration(&mut self, it: &oxc::ast::ast::VariableDeclaration<'data>) {
		if !self.flags.destructure_rewrites {
			walk::walk_variable_declaration(self, it);
			return;
		}

		let mut restids: Vec<Atom<'data>> = Vec::new();
		let mut location_assigned: bool = false;
		self.handle_var_declarator(&it, &mut restids, &mut location_assigned);

		if location_assigned || restids.len() > 0 {
			let declare_local_location = location_assigned;
			self.jschanges.add(rewrite!(
				Span::new(it.span.end, it.span.end),
				CleanFunction {
					restids,
					expression: false,
					location_assigned,
					wrap: false,
					declare_local_location,
				}
			));
		}
	}

	#[coverage_checked(AssignmentExpression)]
	fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'data>) {
		audit_skip!(
			it.left,
			"left side is handled manually to preserve assignment/destructuring rewrites"
		);
		match &it.left {
			AssignmentTarget::AssignmentTargetIdentifier(s) => {
				if &s.name == "location" {
					self.jschanges.add(rewrite!(
						it.span,
						Assignment {
							name: s.name,
							rhs: it.right.span(),
							op: it.operator,
						}
					));
				}
			}
			AssignmentTarget::StaticMemberExpression(_)
			| AssignmentTarget::ComputedMemberExpression(_) => {
				self.handle_assignment_target_member(&it.left);
			}
			AssignmentTarget::ObjectAssignmentTarget(o) => {
				if self.flags.destructure_rewrites {
					let mut restids: Vec<Atom<'data>> = Vec::new();
					let mut location_assigned: bool = false;
					self.recurse_object_assignment_target(o, &mut restids, &mut location_assigned);

					if restids.len() > 0 || location_assigned {
						self.jschanges.add(rewrite!(
							it.span,
							WrapObjectAssignment {
								restids,
								location_assigned
							}
						));
					}
				}
			}
			AssignmentTarget::ArrayAssignmentTarget(a) => {
				if self.flags.destructure_rewrites {
					let mut restids: Vec<Atom<'data>> = Vec::new();
					let mut location_assigned: bool = false;
					self.recurse_array_assignment_target(a, &mut restids, &mut location_assigned);
					if restids.len() > 0 || location_assigned {
						self.jschanges.add(rewrite!(
							it.span,
							WrapObjectAssignment {
								restids,
								location_assigned
							}
						));
					}
				}
			}
			AssignmentTarget::PrivateFieldExpression(p) => {
				walk::walk_expression(self, &p.object);
			}
			_ => {}
		}
		walk::walk_expression(self, &it.right);
	}
}
