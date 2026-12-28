// DSH 0.3.0-rc.1 request hooks and stream settlement, adapted under LICENSE-DSH.
import { official } from '../host.js'
import { createRequestMaintenance } from './request-maintenance.js'
import { scopedCompaction } from './compaction.js'
export { knownUnsignedReplay, protectsReplayPrefix, registerRuntimeContextRequestPruning } from './request-maintenance.js'

const [
  { default: StockAgentLoop, DEFAULT_MAX_PARALLEL_TOOL_CALLS },
  { assembleContextFor },
  { AssistantStreamAccumulator, BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, LlmAttemptId,
    LlmError, createAssistantMessage, createDeveloperMessage, markAgentLoopRequest },
  { canonicalHeader, headerEquals },
  { deepFreeze },
  { renderContextSections, renderPrompt },
  { ToolBatchExecutionError },
] = await Promise.all([
  official('@deepseek-ai/dsh-agent-loop'),
  official('@deepseek-ai/dsh-agent'),
  official('@deepseek-ai/dsh-llm'),
  official('@deepseek-ai/dsh-session-store'),
  official('@deepseek-ai/dsh-util-values'),
  official('@deepseek-ai/dsh-system-prompt'),
  official('@deepseek-ai/dsh-tools'),
])

class AssistantStreamAttempt {
	nextRevision;
	turn;
	step;
	emit;
	accumulator = new AssistantStreamAccumulator();
	assembler = new BlockAssembler();
	index = 0;
	terminal = false;
	attemptId;
	get ended() {
		return this.terminal;
	}
	constructor(sessionId, attempt, nextRevision, turn, step, emit) {
		this.nextRevision = nextRevision;
		this.turn = turn;
		this.step = step;
		this.emit = emit;
		this.attemptId = LlmAttemptId(`${sessionId}:${attempt}`);
	}
	start() {
		this.emit({
			type: "start",
			attemptId: this.attemptId,
			revision: this.nextRevision(),
			turn: this.turn,
			step: this.step
		});
	}
	push(chunk) {
		const timed = this.accumulator.push({
			time: Date.now(),
			chunk
		});
		this.assembler.push(timed.chunk);
		this.emit({
			type: "chunk",
			attemptId: this.attemptId,
			revision: this.nextRevision(),
			index: this.index++,
			time: timed.time,
			chunk: timed.chunk
		});
	}
	settle(eventType, append) {
		let seq;
		try {
			seq = append();
		} catch (error) {
			this.abandon();
			throw error;
		}
		this.terminal = true;
		this.emit({
			type: "end",
			attemptId: this.attemptId,
			revision: this.nextRevision(),
			index: this.index,
			outcome: {
				kind: "committed",
				eventType,
				seq
			}
		});
	}
	abandon() {
		this.terminal = true;
		this.emit({
			type: "end",
			attemptId: this.attemptId,
			revision: this.nextRevision(),
			index: this.index,
			outcome: { kind: "abandoned" }
		});
	}
	get stream() {
		return [...this.accumulator.snapshot()];
	}
	blocks() {
		return this.assembler.blocks();
	}
	interruptedBlocks() {
		return this.assembler.interruptedBlocks();
	}
	get usage() {
		return this.assembler.usage;
	}
	get finish() {
		return this.assembler.finish;
	}
	get replayState() {
		return this.assembler.replayState;
	}
};

class RequestSteps {
	async step(decision) {
		if (this.phase.kind !== "running") throw new Error(`agent "${this.id}": step outside running phase`);
		const { turn, step, abort: { signal } } = this.phase;
		signal.throwIfAborted();
		const { assembly } = decision;
		const tools = this.loopCtx.get("aiosToolSchemas")?.projectNative(assembly.tools, decision.toolStep) ?? assembly.tools;
		const textAudit = this.loopCtx.get("aiosContextTextAudit");
		const auditedSections = textAudit && assembly.sections.map(section => ({ name: section.name,
			text: renderPrompt({ ...assembly, sections: [section] }) })).filter(section => section.text.length > 0);
		const position = { turn, step };
		const maintenance = createRequestMaintenance(this, position, signal, decision.toolStep, {
			scopedCompaction, isOverflow: failure => failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE,
			markRequest: markAgentLoopRequest, freezeMessage: deepFreeze, headersEqual: headerEquals
		});
		let firstAttempt = true;
		let requestAttempt = 0;
		while (true) {
			const { config, preparedCall } = await this.prepareRequest(turn, step, decision.selection, signal);
			const sections = renderContextSections(this.loopCtx.systemPrompt.refreshContext(assembly, {
				...assembleContextFor(this, signal),
				modelSelection: decision.selection
			}));
			const context = this.runtimeContext.project(sections);
			signal.throwIfAborted();
			let startsRequestSeries = firstAttempt && decision.startsRequestSeries === true;
			if (firstAttempt && !startsRequestSeries && tools !== assembly.tools && preparedCall?.toolUpdate === "in-history") {
				// This adapter otherwise includes removed definitions from the old request series.
				const currentNames = new Set(tools.map(tool => tool.name));
				startsRequestSeries = this.session.requestHeader()?.tools?.some(tool => !currentNames.has(tool.name)) === true;
			}
			for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) this.session.append("system/message", {
				turn,
				step,
				message
			}, intent);
			let contextAdmitted = false;
			if (firstAttempt) for (const message of decision.messages) if (message.source.kind === "runtime-context") {
				if (context !== void 0 && !contextAdmitted) {
					this.session.append("user/message", context, { surfaceOp: "append" });
					contextAdmitted = true;
				}
			} else this.session.append("user/message", message, { surfaceOp: "append" });
			if (context !== void 0 && !contextAdmitted) this.session.append("user/message", context, { surfaceOp: "append" });
			firstAttempt = false;
			const request = await this.buildRequest(maintenance, config, preparedCall, tools, position, startsRequestSeries, signal);
			const live = new AssistantStreamAttempt(this.session.id, ++this.assistantAttemptCounter, () => ++this.assistantStreamRevision, turn, step, (frame) => {
				this.dispatch.emit("agent/assistant-stream", { frame });
			});
			let started = false;
			let action;
			let overflowRetried = false;
			try {
				signal.throwIfAborted();
				maintenance.submitted(request, {
					turn,
					step,
					attempt: requestAttempt++
				});
				textAudit?.submitted(this, request, { turn, step, attempt: requestAttempt - 1 }, auditedSections, sections);
				const startTime = Date.now();
				const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);
				signal.throwIfAborted();
				live.start();
				started = true;
				for await (const chunk of stream) {
					signal.throwIfAborted();
					live.push(chunk);
				}
				const endTime = Math.max(startTime, Date.now());
				signal.throwIfAborted();
				const finish = live.finish;
				if (finish.kind === "error" || finish.kind === "aborted") {
					live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {
						turn,
						step,
						stream: live.stream
					}).seq);
					const retry = maintenance.recoverOverflow(finish.failure, request);
					if (retry !== void 0 && await retry) {
						overflowRetried = true;
					}
				}
				if (!overflowRetried) {
					action = await this.dispatch.waterfall("agent/request-finish", {
						turn,
						step,
						attemptId: live.attemptId,
						config,
						reason: finish,
						...live.usage === void 0 ? {} : { usage: live.usage },
						startTime,
						endTime,
						retryPolicy: preparedCall?.retryPolicy,
						signal
					}, () => Promise.resolve(void 0));
				}
				signal.throwIfAborted();
			} catch (error) {
				if (started && !live.ended) try {
					if (signal.aborted) {
						const content = live.interruptedBlocks();
						if (content.length > 0) live.settle("assistant/message", () => this.session.append("assistant/message", {
							turn,
							step,
							message: createAssistantMessage({
								content,
								source: {
									provider: request.provider,
									model: request.model,
									...live.replayState === void 0 ? {} : { replayState: live.replayState }
								}
							}),
							interrupted: true,
							...live.usage === void 0 ? {} : { usage: live.usage },
							stream: live.stream
						}, { surfaceOp: "append" }).seq);
						else live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {
							turn,
							step,
							stream: live.stream
						}).seq);
					} else live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {
						turn,
						step,
						stream: live.stream
					}).seq);
				} catch (settlementError) {
					throw new AggregateError([error, settlementError], "Assistant stream failed and its durable settlement was rejected", { cause: error });
				}
				const retry = signal.aborted ? void 0 : maintenance.recoverOverflow(error, request);
				if (retry !== void 0 && await retry) continue;
				throw error;
			}
			try {
				if (overflowRetried) continue;
				if (action?.kind === "retry") {
					if (!live.ended) live.settle("assistant/attempt", () => this.session.append("assistant/attempt", {
						turn,
						step,
						stream: live.stream
					}).seq);
					signal.throwIfAborted();
					await action.beforeResend?.();
					signal.throwIfAborted();
					continue;
				}
				const finish = live.finish;
				if (finish.kind === "error" || finish.kind === "aborted") throw LlmError.fromFailure(finish.failure);
				const message = createAssistantMessage({
					content: live.blocks(),
					source: {
						provider: request.provider,
						model: request.model,
						...live.replayState !== void 0 ? { replayState: live.replayState } : {}
					}
				});
				live.settle("assistant/message", () => this.session.append("assistant/message", {
					turn,
					step,
					message,
					...live.usage === void 0 ? {} : { usage: live.usage },
					stream: live.stream
				}, { surfaceOp: "append" }).seq);
				maintenance.accepted(request);
				if (finish.kind === "max-tokens") return { kind: "max-tokens" };
				const toolCalls = message.content.filter((block) => block.type === "tool-call");
				if (toolCalls.length === 0) return { kind: "completed" };
				const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get();
				try {
					const result = await this.loopCtx.tools.execute({
						calls: toolCalls,
						signal,
						agent: this,
						log: {
							turn,
							step
						},
						maxParallelToolCalls,
						toolStep: decision.toolStep
					});
					for (const context of result.additionalContexts) this.inbox.splice("next-step", this.inbox.nextStep.length, 0, [context]);
					return result.concluded ? { kind: "completed" } : null;
				} catch (error) {
					if (!(error instanceof ToolBatchExecutionError)) throw error;
					for (const context of error.partial.additionalContexts) this.inbox.splice("next-step", this.inbox.nextStep.length, 0, [context]);
					throw error.cause;
				}
			} catch (error) {
				if (!live.ended) live.abandon();
				throw error;
			}
		}
	}
	prepareRequestSurface(config, preparedCall, tools, position, startsRequestSeries, signal) {
		const { session } = this;
		const surfaceGeneration = session.surface.contentGeneration;
		const header = canonicalHeader({
			config,
			...preparedCall === void 0 ? {} : { adapterDefaults: preparedCall.adapterDefaults },
			...tools.length > 0 ? { tools } : {}
		});
		const baseline = this.session.requestHeader();
		const startsSeries = startsRequestSeries || this.requestSurfaceGeneration !== surfaceGeneration;
		let headerSeq;
		if (!this.requestHeaderLogged) {
			headerSeq = this.session.append("request/header", {
				header,
				reason: baseline === void 0 ? "initial" : "resume",
				...startsSeries ? { startsSeries: true } : {}
			}).seq;
			this.requestHeaderLogged = true;
		} else if (baseline === void 0 || !headerEquals(baseline, header)) headerSeq = this.session.append("request/header", {
			header,
			reason: "change",
			...startsSeries ? { startsSeries: true } : {}
		}).seq;
		else if (startsSeries) this.session.append("request/header", {
			header,
			reason: "series"
		});
		if (baseline !== void 0 && headerSeq !== void 0) {
			const previousNames = new Set(baseline.tools?.map((tool) => tool.name));
			const currentNames = new Set(tools.map((tool) => tool.name));
			const additions = tools.filter((tool) => !previousNames.has(tool.name)).map((tool) => ({
				type: "tool-addition",
				toolName: tool.name
			}));
			const removals = (baseline.tools ?? []).filter((tool) => !currentNames.has(tool.name)).map((tool) => ({
				type: "tool-removal",
				toolName: tool.name
			}));
			if (additions.length > 0 || removals.length > 0) session.append("developer/message", {
				...position,
				message: createDeveloperMessage({
					source: { kind: "tool-registry" },
					content: [...additions, ...removals]
				}),
				...additions.length > 0 ? { headerSeq } : {}
			}, { surfaceOp: "append" });
		}
		this.requestSurfaceGeneration = surfaceGeneration;
		const contextWindow = preparedCall?.context?.contextWindow;
		const systemPromptUpdate = preparedCall?.systemPromptUpdate;
		const requestContext = {
			provider: config.provider,
			model: config.model,
			...contextWindow === void 0 ? {} : { contextWindow },
			...systemPromptUpdate === void 0 ? {} : { systemPromptUpdate }
		};
		const previousContext = session.requestContext();
		if (previousContext?.provider !== requestContext.provider || previousContext.model !== requestContext.model || previousContext.contextWindow !== requestContext.contextWindow || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) session.append("request/context", requestContext);
		signal.throwIfAborted();
		deepFreeze(header);
		return { header, contextWindow, startsSeries };
	}
	async buildRequest(maintenance, config, preparedCall, tools, position, startsRequestSeries, signal) {
		return maintenance.build(preparedCall, forceSeries =>
			this.prepareRequestSurface(config, preparedCall, tools, position, startsRequestSeries || forceSeries, signal));
	}
}

const { constructor: _constructor, ...hooks } = Object.getOwnPropertyDescriptors(RequestSteps.prototype)
export const buildRequestProjectionAvailable = typeof StockAgentLoop.prototype.initializeAgent === 'function'

// The host runs setup before publication and driver wakeup, on startup and resume.
// Install only on agents created by this factory. The host prototype stays untouched.
class AgentLoop extends StockAgentLoop {
  initializeAgent(ownerCtx, options) {
    const { setup } = options
    return super.initializeAgent(ownerCtx, {
      ...options,
      setup(ctx, agent) {
        for (const method of ['preStep', 'step', 'prepareRequest', 'buildRequest']) {
          if (typeof agent[method] !== 'function') throw new Error('AIOS requires DSH agent method ' + method)
        }
        Object.defineProperties(agent, hooks)
        return setup?.(ctx, agent)
      },
    })
  }
}

export { AgentLoop, AgentLoop as default, DEFAULT_MAX_PARALLEL_TOOL_CALLS }
