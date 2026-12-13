import { CommentListObject } from 'types/commentTypes';
import { describe, expect, it } from 'vitest';
import { clientSettingsInitial } from '../../atoms/settingsState';
import { Alert, Host, Service } from '../../types/hostAndServiceTypes';
import {
	buildAnalysisMessages,
	buildHistoricalAnalysisMessages,
	buildMonitoringSignature,
	buildSystemPrompt,
	cleanLlmContentForSpeech,
	formatResponseDuration,
	getLlmHistoryColor,
	MAX_HOST_PROBLEMS_FOR_LLM,
	parseLlmContent,
	parseThinkingContent,
} from './llmAnalysis';

const createHost = (overrides: Partial<Host> = {}): Host => ({
	name: 'web-01',
	last_time_up: 0,
	status: 4,
	is_flapping: false,
	problem_has_been_acknowledged: false,
	scheduled_downtime_depth: 0,
	state_type: 1,
	next_check: 0,
	last_check: 0,
	check_type: 0,
	notifications_enabled: true,
	current_attempt: 3,
	max_attempts: 3,
	plugin_output: 'Host unreachable',
	checks_enabled: true,
	...overrides,
});

const createService = (overrides: Partial<Service> = {}): Service => ({
	host_name: 'web-01',
	description: 'HTTP',
	last_time_ok: 0,
	problem_has_been_acknowledged: false,
	scheduled_downtime_depth: 0,
	status: 16,
	is_flapping: false,
	state_type: 1,
	notifications_enabled: true,
	next_check: 0,
	last_check: 0,
	check_type: 0,
	current_attempt: 3,
	max_attempts: 3,
	plugin_output: 'Connection refused',
	checks_enabled: true,
	...overrides,
});

const createAlert = (overrides: Partial<Alert> = {}): Alert => ({
	name: 'web-01',
	host_name: 'web-01',
	timestamp: new Date('2026-07-24T10:00:00Z').getTime(),
	state: 32,
	state_type: 1,
	description: 'HTTP',
	plugin_output: 'Connection refused',
	object_type: 2,
	...overrides,
});

describe('LocalLLM prompt preparation', () => {
	it('substitutes prompt variables and appends enabled instructions', () => {
		const settings = {
			...clientSettingsInitial,
			llmSystemPrompt: 'Today is {{DATE}}, {{DAY_OF_WEEK}} at {{TIME}}.',
			llmThinkingLevel: 'off' as const,
			doomguyEnabled: true,
			llmDoomguyPrompt: 'Include Doomguy.',
		};
		const prompt = buildSystemPrompt(settings, new Date('2026-07-24T12:34:56Z'));

		const now = new Date('2026-07-24T12:34:56Z');
		expect(prompt).toContain(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`);
		expect(prompt).not.toMatch(/\{\{.+\}\}/);
		expect(prompt).toContain('no chain-of-thought');
		expect(prompt).toContain('Include Doomguy.');
	});

	it('keeps the date, weekday, and time on the same local day near midnight', () => {
		const now = new Date(2026, 6, 24, 23, 30);
		const prompt = buildSystemPrompt({
			...clientSettingsInitial,
			llmSystemPrompt: '{{DATE}} | {{DAY_OF_WEEK}} | {{TIME}}',
			doomguyEnabled: false,
		}, now);

		expect(prompt).toContain(`2026-07-24 | ${now.toLocaleDateString(undefined, { weekday: 'long' })} | ${now.toLocaleTimeString(undefined, { hour12: false })}`);
	});

	it('builds a stable signature that changes with status and filters', () => {
		const alpha = createHost({ name: 'alpha' });
		const bravo = createHost({ name: 'bravo' });
		const first = buildMonitoringSignature(
			[bravo, alpha],
			[createService()],
			clientSettingsInitial,
		);
		const reordered = buildMonitoringSignature(
			[alpha, bravo],
			[createService()],
			clientSettingsInitial,
		);
		const changed = buildMonitoringSignature(
			[alpha, createHost({ name: 'bravo', status: 8 })],
			[createService()],
			{ ...clientSettingsInitial, hideServiceCritical: true },
		);

		expect(reordered).toBe(first);
		expect(changed).not.toBe(first);
	});

	it('changes the signature when host or service acknowledgements change', () => {
		const host = createHost();
		const service = createService();
		const original = buildMonitoringSignature([host], [service], clientSettingsInitial);

		expect(buildMonitoringSignature(
			[{ ...host, problem_has_been_acknowledged: true }],
			[service],
			clientSettingsInitial,
		)).not.toBe(original);
		expect(buildMonitoringSignature(
			[host],
			[{ ...service, problem_has_been_acknowledged: true }],
			clientSettingsInitial,
		)).not.toBe(original);
	});

	it('includes service comment authors and text and tracks comment changes', () => {
		const service = createService({ problem_has_been_acknowledged: true });
		const settings = { ...clientSettingsInitial, hideServiceAcked: false };
		const comments: CommentListObject = {
			hosts: {},
			services: { 'web-01_HTTP': { comments: [{
				host_name: 'web-01', service_description: 'HTTP', comment_type: 2,
				author: 'Chris', entry_time: 1, comment_data: 'Deployment in progress.',
			}] } },
		};
		const messages = buildAnalysisMessages('system', [], [service], [], settings, comments);
		expect(messages[1].content).toContain('Author: Chris; Comment: Deployment in progress.');
		const initial = buildMonitoringSignature([], [service], settings);
		const updated = buildMonitoringSignature([], [service], settings, comments);
		expect(updated).not.toBe(initial);
		comments.services['web-01_HTTP'].comments[0].comment_data = 'Deployment complete.';
		expect(buildMonitoringSignature([], [service], settings, comments)).not.toBe(updated);
		const hiddenSettings = { ...settings, hideServiceAcked: true };
		expect(buildMonitoringSignature([], [service], hiddenSettings, comments))
			.toBe(buildMonitoringSignature([], [service], hiddenSettings));
	});

	it('uses the all-clear prompt when there are no problems', () => {
		const messages = buildAnalysisMessages(
			'system',
			[],
			[],
			[],
			{ ...clientSettingsInitial, llmPromptAllOk: 'Everything is fine.' },
		);

		expect(messages).toEqual([
			{ role: 'system', content: 'system' },
			{ role: 'user', content: 'Everything is fine.' },
		]);
	});

	it('protects context size and omits detailed problem payloads', () => {
		const hosts = Array.from(
			{ length: MAX_HOST_PROBLEMS_FOR_LLM + 1 },
			(_, index) => createHost({ name: `host-${index}` }),
		);
		const messages = buildAnalysisMessages(
			'system',
			hosts,
			[],
			[],
			clientSettingsInitial,
		);

		expect(messages[1].content).toContain('21 host problems (limit is 20)');
		expect(messages[1].content).not.toContain('Host unreachable');
	});

	it('serializes problems and conditionally includes recent alerts', () => {
		const visible = buildAnalysisMessages(
			'system',
			[createHost()],
			[createService()],
			[createAlert()],
			{ ...clientSettingsInitial, hideMostRecentAlertSection: false },
		);
		const hidden = buildAnalysisMessages(
			'system',
			[createHost()],
			[createService()],
			[createAlert()],
			{ ...clientSettingsInitial, hideMostRecentAlertSection: true },
		);

		expect(visible[1].content).toContain('Host Issues (1)');
		expect(visible[1].content).toContain('Service Issues (1)');
		expect(visible[1].content).toContain('Recent Alerts (1)');
		expect(hidden[1].content).not.toContain('Recent Alerts');
	});
});

describe('LocalLLM response parsing', () => {
	it('extracts tagged and closing-tag-only reasoning', () => {
		expect(parseThinkingContent('<think>reasoning</think>Answer')).toEqual({
			thinkingContent: 'reasoning',
			mainContent: 'Answer',
		});
		expect(parseThinkingContent('reasoning only</think>Answer')).toEqual({
			thinkingContent: 'reasoning only',
			mainContent: 'Answer',
		});
	});

	it('extracts emoji and Doomguy speech while combining reasoning', () => {
		const parsed = parseLlmContent(
			'<think>tagged</think>🚨 Fix `HTTP`. Doomguy says: “Check web-01.”',
			'backend reasoning',
			2,
		);

		expect(parsed).toEqual({
			content: 'Fix `HTTP`.',
			emoji: '🚨',
			shortResponse: 'Check web-01.',
			thinkingContent: 'backend reasoning\n\ntagged',
		});
	});

	it('selects fallback emoji and severity colors from issue state', () => {
		expect(parseLlmContent('All good', undefined, 0).emoji).toBe('✅');
		expect(parseLlmContent('Some issues', undefined, 1).emoji).toBe('⚠️');
		expect(parseLlmContent('Many issues', undefined, 11).emoji).toBe('🚨');
		expect(getLlmHistoryColor([], [createService({ status: 8 })])).toBe('orange');
		expect(getLlmHistoryColor([], [createService({ status: 4 })])).toBe('yellow');
		expect(getLlmHistoryColor([createHost({ status: 4 })], [])).toBe('red');
	});

	it('promotes historical exclusions to system instructions without active-issue persona guidance', () => {
		const prompt = 'Summarize significant issues. Do not mention APT checks or updates.';
		const { messages } = buildHistoricalAnalysisMessages([
			createAlert({ description: 'APT', plugin_output: 'CRITICAL: updates available' }),
		], { ...clientSettingsInitial, llmPromptHistorical: prompt, doomguyEnabled: true });

		expect(messages[0].role).toBe('system');
		expect(messages[0].content).toContain(prompt);
		expect(messages[0].content).toContain('including topic exclusions, before selecting significant events');
		expect(messages[0].content).not.toContain(clientSettingsInitial.llmDoomguyPrompt);
		expect(messages[1].content).toContain('CRITICAL: updates available');
		expect(messages[1].content).not.toContain(prompt);
		expect(messages.map(message => message.content).join('\n').split(prompt)).toHaveLength(2);
		expect(messages[0].content).not.toContain('begin with one emoji');
	});

	it('uses a neutral historical fallback regardless of event count and preserves AI emoji', () => {
		expect(parseLlmContent('Routine history', undefined, 100, '📊').emoji).toBe('📊');
		expect(parseLlmContent('✅ Normal activity', undefined, 100, '📊').emoji).toBe('✅');
		expect(parseLlmContent('🌤️ Recovered', undefined, 100, '📊').emoji).toBe('🌤️');
		expect(parseLlmContent('🚨 Serious incident', undefined, 1, '📊').emoji).toBe('🚨');
	});

	it('formats duration and strips display markup for speech', () => {
		expect(formatResponseDuration(100)).toBe('1s');
		expect(formatResponseDuration(2_600)).toBe('3s');
		expect(cleanLlmContentForSpeech('🚨 **Fix** `HTTP`\n- now')).toBe(' Fix HTTP\nnow');
	});
});
