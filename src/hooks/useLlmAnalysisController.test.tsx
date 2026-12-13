import { commentlistAtom } from 'atoms/commentlistAtom';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLlmAtoms, historicalLlmAtoms } from '../atoms/llmAtom';
import { alertAtom } from '../atoms/alertAtom';
import { hostAtom } from '../atoms/hostAtom';
import { serviceAtom } from '../atoms/serviceAtom';
import { clientSettingsAtom, clientSettingsInitial } from '../atoms/settingsState';
import { Host, Service } from '../types/hostAndServiceTypes';
import { useLlmAnalysisController } from './useLlmAnalysisController';

const transportMocks = vi.hoisted(() => ({
	requestLlmChat: vi.fn(),
}));

const audioMocks = vi.hoisted(() => ({
	speakAudio: vi.fn(),
}));

vi.mock('../components/llm/llmTransport', () => transportMocks);
vi.mock('../helpers/audio', () => audioMocks);

const createWrapper = (store: ReturnType<typeof createStore>) => {
	return function Wrapper({ children }: { children: ReactNode }) {
		return <Provider store={store}>{children}</Provider>;
	};
};

const createHost = (status = 4): Host => ({
	name: 'web-01',
	last_time_up: 0,
	status,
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
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-07-24T12:00:00Z'));
	transportMocks.requestLlmChat.mockReset();
	audioMocks.speakAudio.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('useLlmAnalysisController', () => {
	it('runs the initial analysis after five seconds and stores the response', async () => {
		const store = createStore();
		transportMocks.requestLlmChat.mockResolvedValue({
			content: '✅ All systems operational.',
			model: 'test-model',
		});
		const { result } = renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		expect(transportMocks.requestLlmChat).not.toHaveBeenCalled();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});

		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();
		expect(result.current.history).toHaveLength(1);
		expect(result.current.llmResponse).toBe('All systems operational.');
		expect(result.current.currentHistoryItem?.model).toBe('test-model');
		expect(result.current.isLoading).toBe(false);
	});

	it('debounces monitoring-data changes for two seconds', async () => {
		const store = createStore();
		transportMocks.requestLlmChat.mockResolvedValue({
			content: '⚠️ Host is down.',
			model: 'test-model',
		});
		renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		act(() => {
			store.set(hostAtom, {
				...store.get(hostAtom),
				stateArray: [createHost()],
			});
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_999);
		});
		expect(transportMocks.requestLlmChat).not.toHaveBeenCalled();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();
	});

	it('reanalyzes acknowledged services and sends their updated acknowledgement status', async () => {
		const store = createStore();
		const services: Service[] = ['HTTP', 'Disk'].map(description => ({
			...createHost(16),
			host_name: 'web-01',
			description,
			last_time_ok: 0,
		}));
		store.set(serviceAtom, { ...store.get(serviceAtom), stateArray: services });
		store.set(clientSettingsAtom, { ...clientSettingsInitial, hideServiceAcked: false });
		transportMocks.requestLlmChat.mockResolvedValue({ content: '⚠️ Service problems.' });
		renderHook(() => useLlmAnalysisController(), { wrapper: createWrapper(store) });

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();

		for (const acknowledged of [true, false]) {
			const previousCalls = transportMocks.requestLlmChat.mock.calls.length;
			act(() => {
				store.set(serviceAtom, {
					...store.get(serviceAtom),
					stateArray: services.map(service => ({
						...service,
						problem_has_been_acknowledged: acknowledged,
					})),
				});
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_999);
			});
			expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(previousCalls);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(previousCalls + 1);
			const messages = transportMocks.requestLlmChat.mock.lastCall?.[0].messages;
			expect(messages[1].content).toContain('Service Issues (2)');
			expect(messages[1].content.match(/Acknowledged: (Yes|No)/g)).toEqual([
				`Acknowledged: ${acknowledged ? 'Yes' : 'No'}`,
				`Acknowledged: ${acknowledged ? 'Yes' : 'No'}`,
			]);
		}
	});

	it('reanalyzes when acknowledgement comments arrive after the status poll', async () => {
		const store = createStore();
		store.set(hostAtom, {
			...store.get(hostAtom),
			stateArray: [{ ...createHost(), problem_has_been_acknowledged: true }],
		});
		store.set(clientSettingsAtom, { ...clientSettingsInitial, hideHostAcked: false });
		transportMocks.requestLlmChat.mockResolvedValue({ content: '⚠️ Acknowledged host.' });
		renderHook(() => useLlmAnalysisController(), { wrapper: createWrapper(store) });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});

		const commentState = {
			...store.get(commentlistAtom),
			commentlistObject: {
				hosts: { 'web-01': { comments: [{
					host_name: 'web-01', service_description: '', comment_type: 1,
					author: 'Chris', entry_time: Date.now(),
					comment_data: 'Replacing the failed switch. ETA 15 minutes.',
				}] } },
				services: {},
			},
		};
		act(() => { store.set(commentlistAtom, commentState); });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(2_000);
		});
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(2);
		expect(transportMocks.requestLlmChat.mock.lastCall?.[0].messages[1].content)
			.toContain('Author: Chris; Comment: Replacing the failed switch. ETA 15 minutes.');

		act(() => { store.set(commentlistAtom, { ...commentState, lastUpdate: Date.now() }); });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(2);
	});

	it('uses updated prompt settings without cancelling the initial analysis', async () => {
		const store = createStore();
		transportMocks.requestLlmChat.mockResolvedValue({
			content: '✅ Updated prompt used.',
			model: 'test-model',
		});
		renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		act(() => {
			store.set(clientSettingsAtom, {
				...store.get(clientSettingsAtom),
				llmPromptAllOk: 'Use this updated all-clear prompt.',
			});
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});

		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();
		expect(transportMocks.requestLlmChat.mock.calls[0][0].messages[1].content)
			.toBe('Use this updated all-clear prompt.');
	});

	it('reports missing configuration without sending a request', async () => {
		const store = createStore();
		store.set(clientSettingsAtom, {
			...clientSettingsInitial,
			llmServerBaseUrl: '',
		});
		const { result } = renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		await act(async () => {
			result.current.analyze();
		});

		expect(transportMocks.requestLlmChat).not.toHaveBeenCalled();
		expect(result.current.error).toMatch(/base URL is not configured/);
	});

	it.each([
		[{ error: { message: 'Model "missing-model" not found' } }, 'Model "missing-model" not found'],
		[{ error: 'max_tokens exceeds the context window' }, 'max_tokens exceeds the context window'],
		[{}, 'Check the selected backend, model, and thinking level in settings.'],
	])('shows actionable guidance and server details for a 400 response', async (data, detail) => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		transportMocks.requestLlmChat.mockRejectedValue({
			isAxiosError: true,
			response: { status: 400, statusText: 'Bad Request', data },
		});
		const { result } = renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(createStore()),
		});

		await act(async () => {
			result.current.analyze();
		});

		expect(result.current.error).toContain('The LLM server rejected the request (400).');
		expect(result.current.error).toContain(detail);
		expect(result.current.isLoading).toBe(false);
		expect(result.current.history).toHaveLength(0);
	});

	it.each([
		['http://10.200.0.82:1234', true],
		[window.location.origin, false],
	])('reports network failures at %s with appropriate CORS guidance', async (baseUrl, expectCors) => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const store = createStore();
		store.set(clientSettingsAtom, { ...clientSettingsInitial, llmServerBaseUrl: baseUrl });
		transportMocks.requestLlmChat.mockRejectedValue({
			isAxiosError: true,
			code: 'ERR_NETWORK',
			message: 'Network Error',
		});
		const { result } = renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		await act(async () => {
			result.current.analyze();
		});

		expect(result.current.error).toContain('Cannot connect to the LLM server.');
		expect(result.current.error.includes('Possible CORS error')).toBe(expectCors);
		if (expectCors) {
			expect(result.current.error).toContain(`allow this dashboard origin: ${window.location.origin}`);
			expect(result.current.error).toContain('Check the browser console for CORS details.');
		}
		expect(result.current.isLoading).toBe(false);
	});

	it('ignores a late failure from an aborted request while its replacement is thinking', async () => {
		let rejectOld!: (error: unknown) => void;
		let resolveNew!: (response: { content: string; model: string }) => void;
		transportMocks.requestLlmChat
			.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
			.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
		const { result } = renderHook(() => useLlmAnalysisController(), { wrapper: createWrapper(createStore()) });
		act(() => { result.current.analyze(); });
		act(() => { result.current.analyze(); });
		await act(async () => {
			rejectOld({ isAxiosError: true, response: { status: 400, data: 'Old failure' } });
		});
		expect(result.current.isLoading).toBe(true);
		expect(result.current.error).toBe('');
		await act(async () => { resolveNew({ content: 'Latest analysis', model: 'test' }); });
		expect(result.current.isLoading).toBe(false);
		expect(result.current.llmResponse).toBe('Latest analysis');
	});

	it('aborts an active analysis request on unmount', async () => {
		const store = createStore();
		let requestSignal: AbortSignal | undefined;
		transportMocks.requestLlmChat.mockImplementation(
			(options: { signal?: AbortSignal }) => {
				requestSignal = options.signal;
				return new Promise(() => undefined);
			},
		);
		const { unmount } = renderHook(() => useLlmAnalysisController(), {
			wrapper: createWrapper(store),
		});

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		unmount();

		expect(requestSignal?.aborted).toBe(true);
		expect(store.get(activeLlmAtoms.loading)).toBe(false);

		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		transportMocks.requestLlmChat.mockRejectedValue({
			isAxiosError: true,
			response: { status: 400, data: { error: 'Invalid model' } },
		});
		const remounted = renderHook(() => useLlmAnalysisController(), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(2);
		expect(remounted.result.current.error).toContain('Invalid model');
		expect(remounted.result.current.isLoading).toBe(false);
		transportMocks.requestLlmChat.mockResolvedValue({ content: 'Recovered analysis', model: 'test' });
		await act(async () => { remounted.result.current.analyze(); });
		expect(remounted.result.current.error).toBe('');
		expect(remounted.result.current.isLoading).toBe(false);
		expect(remounted.result.current.llmResponse).toBe('Recovered analysis');
	});
});


describe('historical analysis', () => {
	it('summarizes only the last 24 hours and ignores identical polls and active issue changes', async () => {
		const store = createStore();
		const event = { name: 'web-01', host_name: 'web-01', description: '', object_type: 1,
			state: 2, state_type: 1, timestamp: Date.now() - 1000, plugin_output: 'Down' };
		store.set(alertAtom, { ...store.get(alertAtom), responseArray: [event,
			{ ...event, timestamp: Date.now() - 90_000_000, plugin_output: 'Old event' }] });
		transportMocks.requestLlmChat.mockResolvedValue({ content: 'Recent incident.', model: 'test' });
		const { result } = renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();
		const prompt = transportMocks.requestLlmChat.mock.calls[0][0].messages[1].content;
		expect(prompt).toContain('Down');
		expect(transportMocks.requestLlmChat.mock.calls[0][0].messages[0].content).toContain(clientSettingsInitial.llmPromptHistorical);
		expect(prompt).not.toContain('Old event');
		act(() => {
			store.set(alertAtom, { ...store.get(alertAtom), responseArray: store.get(alertAtom).responseArray.map(a => ({ ...a })) });
			store.set(hostAtom, { ...store.get(hostAtom), stateArray: [createHost()] });
			store.set(clientSettingsAtom, { ...clientSettingsInitial, llmModel: 'another-model', llmPromptHistorical: 'Custom historical instructions' });
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledOnce();
		act(() => { store.set(alertAtom, { ...store.get(alertAtom), responseArray: [{ ...event, plugin_output: 'Recovered', state: 1 }] }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(2);
		expect(result.current.history).toHaveLength(2);
		expect(transportMocks.requestLlmChat.mock.calls[1][0].messages[0].content).toContain('Custom historical instructions');
	});
});


describe('historical analysis lifecycle and input protection', () => {
	const event = () => ({ name: 'web-01', host_name: 'web-01', description: '', object_type: 1,
		state: 2, state_type: 1, timestamp: Date.now() - 1000, plugin_output: 'Down' });

	it('resumes an interrupted update after navigation, without repeating an unchanged completed summary', async () => {
		const store = createStore();
		store.set(alertAtom, { ...store.get(alertAtom), responseArray: [event()] });
		transportMocks.requestLlmChat.mockResolvedValue({ content: 'First summary', model: 'test' });
		const first = renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		const successfulSignature = store.get(historicalLlmAtoms.signature);
		expect(successfulSignature).not.toBeNull();
		transportMocks.requestLlmChat.mockImplementation(() => new Promise(() => undefined));
		act(() => { store.set(alertAtom, { ...store.get(alertAtom), responseArray: [{ ...event(), state: 1 }] }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
		expect(first.result.current.isLoading).toBe(true);
		first.unmount();
		expect(store.get(historicalLlmAtoms.signature)).toBe(successfulSignature);
		transportMocks.requestLlmChat.mockResolvedValue({ content: 'Updated summary', model: 'test' });
		const second = renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		expect(second.result.current.llmResponse).toBe('Updated summary');
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(3);
		second.unmount();
		renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(3);
	});

	it('bounds historical input and reduces it after a context rejection, exposing actual coverage', async () => {
		const store = createStore();
		store.set(alertAtom, { ...store.get(alertAtom), responseArray: Array.from({ length: 1000 }, (_, i) => ({
			...event(), timestamp: Date.now() - i * 1000, plugin_output: 'Failure '.repeat(1000),
		})) });
		transportMocks.requestLlmChat.mockRejectedValueOnce({ isAxiosError: true,
			response: { status: 400, data: { error: 'exceed_context_size_error' } },
		}).mockResolvedValue({ content: 'Partial summary', model: 'test' });
		const { result } = renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		const first = transportMocks.requestLlmChat.mock.calls[0][0];
		const retry = transportMocks.requestLlmChat.mock.calls[1][0];
		expect(first.maxTokens).toBe(512);
		expect(first.messages[1].content.length).toBeLessThan(14000);
		expect(retry.messages[1].content.length).toBeLessThan(first.messages[1].content.length);
		expect(result.current.currentHistoryItem?.coverage).toMatch(/\d+ of 1000 loaded events/);
		expect(result.current.isLoading).toBe(false);
	});

	it('stops retrying a context error and leaves a usable error state', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const store = createStore();
		store.set(alertAtom, { ...store.get(alertAtom), responseArray: Array.from({ length: 100 }, () => event()) });
		transportMocks.requestLlmChat.mockRejectedValue({ isAxiosError: true,
			response: { status: 400, data: { error: 'context length exceeded' } },
		});
		const { result } = renderHook(() => useLlmAnalysisController(true), { wrapper: createWrapper(store) });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		expect(transportMocks.requestLlmChat).toHaveBeenCalledTimes(4);
		expect(result.current.isLoading).toBe(false);
		expect(result.current.error).toContain('context length exceeded');
		expect(store.get(historicalLlmAtoms.signature)).toBeNull();
	});
});
