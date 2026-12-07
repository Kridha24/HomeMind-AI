import { useState, useEffect, useRef, useCallback } from 'react';

// Cross-browser SpeechRecognition types
interface SpeechRecognitionErrorEvent extends Event {
  error: string;
  message?: string;
}

interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

export interface UseVoiceRecognitionOptions {
  lang?: string;
  onResult?: (transcript: string) => void;
  onError?: (error: string) => void;
  onEnd?: () => void;
}

export function useVoiceRecognition(options: UseVoiceRecognitionOptions = {}) {
  const { lang = 'en-IN', onResult, onError, onEnd } = options;
  const [isListening, setIsListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isSupported, setIsSupported] = useState(false);

  const recognitionRef = useRef<any>(null);
  const speechSynthUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

  // Initialize SpeechRecognition check
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const SpeechRecognition =
        (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      setIsSupported(Boolean(SpeechRecognition));
    }
  }, []);

  // Clean-up speech synthesis (declared before startListening so dependency array is valid)
  const stopSpeaking = useCallback(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    setIsSpeaking(false);
  }, []);

  const stopListening = useCallback(() => {
    if (recognitionRef.current && isListening) {
      try {
        recognitionRef.current.stop();
      } catch (err) {
        console.warn('[useVoiceRecognition] Stop error:', err);
      }
    }
    setIsListening(false);
  }, [isListening]);

  const startListening = useCallback(() => {
    if (typeof window === 'undefined') return;

    const SpeechRecognitionClass =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognitionClass) {
      onError?.('Speech recognition is not supported in this browser.');
      return;
    }

    // Stop current recognition or audio output if active
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {}
    }
    stopSpeaking();

    try {
      const recognition = new SpeechRecognitionClass();
      recognition.continuous = false; // Capture command and finish
      recognition.interimResults = true;
      recognition.lang = lang; // 'en-IN' supports Hinglish and Indian English naturally

      recognition.onstart = () => {
        setIsListening(true);
        setTranscript('');
      };

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        let currentTranscript = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          currentTranscript += result[0].transcript;
        }

        setTranscript(currentTranscript);
        onResult?.(currentTranscript);
      };

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        console.warn('[useVoiceRecognition] Error:', event.error);
        if (event.error !== 'no-speech') {
          onError?.(event.error);
        }
        setIsListening(false);
      };

      recognition.onend = () => {
        setIsListening(false);
        onEnd?.();
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err: any) {
      console.error('[useVoiceRecognition] Failed to start:', err);
      setIsListening(false);
      onError?.(err?.message || 'Could not start microphone');
    }
  }, [lang, onResult, onError, onEnd, stopSpeaking]);

  // Text-to-Speech capability for AI responses
  const speakText = useCallback(
    (textToSpeak: string) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;

      stopSpeaking();

      // Clean markdown characters from text for smooth speech
      const cleanedText = textToSpeak
        .replace(/[#*`_~\[\]()]/g, ' ')
        .replace(/\n+/g, '. ')
        .trim();

      if (!cleanedText) return;

      const utterance = new SpeechSynthesisUtterance(cleanedText);
      utterance.lang = lang;
      utterance.rate = 1.0;
      utterance.pitch = 1.0;

      utterance.onstart = () => setIsSpeaking(true);
      utterance.onend = () => setIsSpeaking(false);
      utterance.onerror = () => setIsSpeaking(false);

      speechSynthUtteranceRef.current = utterance;
      window.speechSynthesis.speak(utterance);
    },
    [lang, stopSpeaking]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {}
      }
      stopSpeaking();
    };
  }, [stopSpeaking]);

  return {
    isListening,
    transcript,
    isSupported,
    isSpeaking,
    startListening,
    stopListening,
    speakText,
    stopSpeaking,
    setTranscript,
  };
}
