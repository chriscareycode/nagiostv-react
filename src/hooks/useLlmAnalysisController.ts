import { commentlistAtom } from 'atoms/commentlistAtom';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import axios from 'axios';
import { useAtom, useAtomValue } from 'jotai';
import { alertAtom } from '../atoms/alertAtom';
import { hostAtom } from '../atoms/hostAtom';
import {
	LLMHistoryItem,
	activeLlmAtoms,
	historicalLlmAtoms,
} from '../atoms/llmAtom';
import { serviceAtom } from '../atoms/serviceAtom';
import { clientSettingsAtom } from '../atoms/settingsState';
import {
	buildAnalysisMessages,
	buildHistoricalAnalysisMessages,
	isLlmContextSizeError,
	buildMonitoringSignature,
	buildSystemPrompt,
	cleanLlmContentForSpeech,
	getLlmHistoryColor,
	parseLlmContent,
} from '../components/llm/llmAnalysis';
import { requestLlmChat } from '../components/llm/llmTransport';
import { getLlmServerErrorDetail } from 'helpers/llmErrors';
import { translate } from 'helpers/language';
import { speakAudio } from '../helpers/audio';
import { filterHostStateArray, filterServiceStateArray } from '../helpers/nagiostv';
import { useLlmHistory } from './useLlmHistory';

const CONSOLE_DEBUG = false;

export function useLlmAnalysisController(historical = false) {
	const atoms = historical ? historicalLlmAtoms : activeLlmAtoms;
	const comments = useAtomValue(commentlistAtom).commentlistObject;
	const alertState = useAtomValue(alertAtom);
	const hostState = useAtomValue(hostAtom);
	const serviceState = useAtomValue(serviceAtom);
	const clientSettings = useAtomValue(clientSettingsAtom);
	const [isLoading, setIsLoading] = useAtom(atoms.loading);
	const [error, setError] = useAtom(atoms.error);
	const historyState = useLlmHistory(historical);
	const [analyzedSignature, setAnalyzedSignature] = useAtom(atoms.signature);
	const addHistoryItem = historyState.addHistoryItem;
	const historyLength = historyState.history.length;
	const hasTriggeredAnalysisRef = useRef(false);
	const pendingReanalysisRef = useRef(false);
	const previousSignatureRef = useRef<string | null>(historical ? analyzedSignature : null);
	const debounceTimerRef = useRef<number | null>(null);
	const initialLoadTimerRef = useRef<number | null>(null);
	const reanalysisTimerRef = useRef<number | null>(null);
	const requestControllerRef = useRef<AbortController | null>(null);
	const queryLlmRef = useRef<() => Promise<void>>(async () => undefined);

	const hostStateArray = useMemo(() => hostState.stateArray || [], [hostState.stateArray]);
	const serviceStateArray = useMemo(
		() => serviceState.stateArray || [],
		[serviceState.stateArray],
	);
	const historicalAlerts = useMemo(() => {
		const now = Date.now();
		return alertState.responseArray.filter(alert => alert.timestamp >= now - 86_400_000 && alert.timestamp <= now)
			.sort((a, b) => a.timestamp - b.timestamp || JSON.stringify(a).localeCompare(JSON.stringify(b)));
	}, [alertState.responseArray]);
	const currentSignature = historical ? JSON.stringify(historicalAlerts) : buildMonitoringSignature(
		hostStateArray,
		serviceStateArray,
		clientSettings,
		comments,
	);

	const queryLLM = useCallback(async () => {
		if (!clientSettings.llmServerBaseUrl) {
			setError('LLM server base URL is not configured. Please configure it in settings.');
			return;
		}

		hasTriggeredAnalysisRef.current = true;
		pendingReanalysisRef.current = false;
		setIsLoading(true);
		setError('');

		requestControllerRef.current?.abort();
		const controller = new AbortController();
		requestControllerRef.current = controller;
		const requestStartedAt = performance.now();

		try {
			const filteredHostStates = filterHostStateArray(hostStateArray, clientSettings);
			const filteredServiceStates = filterServiceStateArray(serviceStateArray, clientSettings);
			const recentAlerts = (alertState.responseArray || []).slice(0, 2);
			let historicalBudget = 12_000;
			let historicalInput = buildHistoricalAnalysisMessages(historicalAlerts, clientSettings, historicalBudget);
			const messages = historical ? historicalInput.messages : buildAnalysisMessages(
				buildSystemPrompt(clientSettings), filteredHostStates, filteredServiceStates,
				recentAlerts, clientSettings, comments,
			);

			if (CONSOLE_DEBUG) {
				console.log('LocalLLM - Sending messages to LLM:', messages);
				console.log(messages[1].content);
			}

			let parsedResponse;
			for (let attempt = 0; ; attempt++) {
				try {
					parsedResponse = await requestLlmChat({
						baseUrl: clientSettings.llmServerBaseUrl,
						backendType: clientSettings.llmBackendType || 'openai-compatible',
						apiKey: clientSettings.llmApiKey,
						model: clientSettings.llmModel || 'openai/gpt-oss-20b',
						messages: historical ? historicalInput.messages : messages,
						...(historical ? { maxTokens: 512 } : {}),
						thinkingLevel: clientSettings.llmThinkingLevel || 'medium',
						signal: controller.signal,
					});

					break;
				} catch (requestError) {
					if (!historical || controller.signal.aborted || !isLlmContextSizeError(requestError)
						|| attempt >= 3 || historicalInput.included <= 1) throw requestError;
					historicalBudget = Math.floor(historicalBudget / 2);
					historicalInput = buildHistoricalAnalysisMessages(historicalAlerts, clientSettings, historicalBudget);
				}
			}
			if (controller.signal.aborted) return;

			if (!parsedResponse) {
				setError('No response received from LLM server.');
				return;
			}

			const timestamp = Date.now();
			const {
				content,
				emoji,
				shortResponse,
				thinkingContent,
			} = parseLlmContent(
				parsedResponse.content,
				parsedResponse.thinkingContent,
				historical ? historicalAlerts.length : hostStateArray.length + serviceStateArray.length,
				historical ? '📊' : undefined,
			);
			const historyItem: LLMHistoryItem = {
				content,
				coverage: historical ? historicalInput.coverage : undefined,
				timestamp,
				emoji,
				model: parsedResponse.model || clientSettings.llmModel || 'unknown',
				responseDurationMs: performance.now() - requestStartedAt,
				color: historical ? 'gray' : getLlmHistoryColor(filteredHostStates, filteredServiceStates),
				shortResponse,
				thinkingContent,
			};
			addHistoryItem(historyItem);
			if (historical) setAnalyzedSignature(currentSignature);

			if (!historical && clientSettings.llmSpeakResponse) {
				speakAudio(
					cleanLlmContentForSpeech(content),
					clientSettings.speakItemsVoice,
				);
			}
		} catch (requestError) {
			if (controller.signal.aborted || axios.isCancel(requestError)) {
				return;
			}
			if (axios.isAxiosError(requestError)) {
				if (requestError.code === 'ECONNABORTED') {
					setError('Request timeout. The LLM server took too long to respond. Try using a smaller model or reduce thinking.');
				} else if (requestError.response?.status === 401) {
					setError('Unauthorized. Please check your LLM API key.');
				} else if (requestError.response?.status === 404) {
					setError('LLM endpoint not found (404). Please check the server URL.');
				} else if (requestError.response?.status === 400) {
					const detail = getLlmServerErrorDetail(requestError.response.data);
					const guidance = translate('The LLM server rejected the request (400). Check the selected backend, model, and thinking level in settings.', clientSettings.language);
					setError(detail ? `${guidance} ${detail}` : guidance);
				} else if (requestError.response?.status === 422) {
					setError('Unprocessable Entity (422). The request was well-formed but contained semantic errors.');
				} else if (requestError.response) {
					const detail = getLlmServerErrorDetail(requestError.response.data);
					setError(`LLM server error: ${requestError.response.status} - ${detail || requestError.response.statusText}`);
				} else if (requestError.code === 'ERR_NETWORK') {
					const message = translate('Cannot connect to the LLM server. Check that the server is running and the URL is correct.', clientSettings.language);
					let isCrossOrigin = false;
					try {
						isCrossOrigin = new URL(clientSettings.llmServerBaseUrl, window.location.href).origin !== window.location.origin;
					} catch {
						// An invalid URL needs connection guidance rather than a CORS diagnosis.
					}
					// Browsers expose CORS blocks as network errors without the specific cause.
					const corsHint = translate('Possible CORS error: Enable CORS on the LLM server and allow this dashboard origin:', clientSettings.language);
					const consoleHint = translate('Check the browser console for CORS details.', clientSettings.language);
					setError(isCrossOrigin
						? `${message} ${corsHint} ${window.location.origin}. ${consoleHint}`
						: message);
				} else if (requestError.request) {
					setError(`Cannot connect to LLM server at ${clientSettings.llmServerBaseUrl}. Please check the URL.`);
				} else {
					setError(`Error: ${requestError.message}`);
				}
			} else {
				setError('An unexpected error occurred.');
			}
			console.error('LocalLLM error:', requestError);
		} finally {
			if (requestControllerRef.current === controller) {
				requestControllerRef.current = null;
				setIsLoading(false);
				if (pendingReanalysisRef.current) {
					pendingReanalysisRef.current = false;
					if (reanalysisTimerRef.current) {
						window.clearTimeout(reanalysisTimerRef.current);
					}
					reanalysisTimerRef.current = window.setTimeout(() => {
						reanalysisTimerRef.current = null;
						void queryLlmRef.current();
					}, 1_000);
				}
			}
		}
	}, [
		historical,
		currentSignature,
		setAnalyzedSignature,
		historicalAlerts,
		comments,
		alertState.responseArray,
		clientSettings,
		addHistoryItem,
		hostStateArray,
		serviceStateArray,
		setError,
		setIsLoading,
	]);

	useEffect(() => {
		queryLlmRef.current = queryLLM;
	}, [queryLLM]);

	const analyze = useCallback(() => {
		hasTriggeredAnalysisRef.current = true;
		void queryLlmRef.current();
	}, []);

	useEffect(() => {
		if (!clientSettings.llmServerBaseUrl) {
			return;
		}

		if (previousSignatureRef.current === null) {
			previousSignatureRef.current = currentSignature;
			initialLoadTimerRef.current = window.setTimeout(() => {
				initialLoadTimerRef.current = null;
				if (
					!hasTriggeredAnalysisRef.current
					&& !isLoading
					&& (historical || historyLength === 0)
				) {
					analyze();
				}
			}, 5_000);
			return () => {
				if (initialLoadTimerRef.current) {
					window.clearTimeout(initialLoadTimerRef.current);
					initialLoadTimerRef.current = null;
				}
			};
		}

		if (previousSignatureRef.current === currentSignature) {
			return;
		}
		previousSignatureRef.current = currentSignature;

		if (isLoading) {
			pendingReanalysisRef.current = true;
			if (debounceTimerRef.current) {
				window.clearTimeout(debounceTimerRef.current);
				debounceTimerRef.current = null;
			}
			return;
		}

		if (debounceTimerRef.current) {
			window.clearTimeout(debounceTimerRef.current);
		}
		debounceTimerRef.current = window.setTimeout(analyze, 2_000);

		return () => {
			if (debounceTimerRef.current) {
				window.clearTimeout(debounceTimerRef.current);
			}
		};
	}, [
		analyze,
		historical,
		clientSettings.llmServerBaseUrl,
		currentSignature,
		historyLength,
		isLoading,
	]);

	useEffect(() => {
		return () => {
			if (requestControllerRef.current) {
				requestControllerRef.current.abort();
				requestControllerRef.current = null;
				setIsLoading(false);
			}
			if (initialLoadTimerRef.current) {
				window.clearTimeout(initialLoadTimerRef.current);
			}
			if (debounceTimerRef.current) {
				window.clearTimeout(debounceTimerRef.current);
			}
			if (reanalysisTimerRef.current) {
				window.clearTimeout(reanalysisTimerRef.current);
			}
		};
	}, [setIsLoading]);

	return {
		...historyState,
		analyze,
		clientSettings,
		error,
		isLoading,
	};
}
