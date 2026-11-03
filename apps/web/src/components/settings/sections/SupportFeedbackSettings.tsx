import React, { useState } from 'react';
import {
  MessageSquare,
  Mail,
  Send,
  AlertCircle,
  Lightbulb,
  HelpCircle,
  CheckCircle2,
  Sparkles,
  ExternalLink,
  MessageCircle,
  Clock,
  ShieldCheck,
  Headphones,
} from 'lucide-react';
import { SettingsCard } from '../primitives/SettingsCard';
import { SettingsStatusBadge } from '../primitives/SettingsStatusBadge';
import { useAuthStore } from '../../../stores/useAuthStore';
import apiClient from '../../../services/apiClient';

type FeedbackType = 'SUGGESTION' | 'COMPLAINT' | 'FEEDBACK' | 'CUSTOM_WORK';
type PriorityType = 'LOW' | 'MEDIUM' | 'HIGH';

export const SupportFeedbackSettings: React.FC = () => {
  const { user, household } = useAuthStore();

  const [type, setType] = useState<FeedbackType>('SUGGESTION');
  const [priority, setPriority] = useState<PriorityType>('MEDIUM');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [contactEmail, setContactEmail] = useState(user?.email || '');
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const adminEmail = 'mihirshekhar887@gmail.com';

  const typeOptions: { id: FeedbackType; label: string; icon: React.ElementType; description: string }[] = [
    {
      id: 'SUGGESTION',
      label: 'Suggestion',
      icon: Lightbulb,
      description: 'New feature idea or workflow improvement',
    },
    {
      id: 'FEEDBACK',
      label: 'Feedback',
      icon: MessageSquare,
      description: 'Your honest thoughts & experience using the app',
    },
    {
      id: 'COMPLAINT',
      label: 'Issue / Bug',
      icon: AlertCircle,
      description: 'Something broken, glitchy or not working',
    },
    {
      id: 'CUSTOM_WORK',
      label: 'Custom Work',
      icon: Sparkles,
      description: 'Special automation, custom module or direct discussion',
    },
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!message.trim()) {
      setStatusMessage({ type: 'error', text: 'Kripya apna message ya description likhein.' });
      return;
    }

    setLoading(true);
    setStatusMessage(null);

    try {
      const response = await apiClient.post('/support/feedback', {
        type,
        priority,
        subject: subject.trim() || `${type} from ${user?.name || 'User'}`,
        message: message.trim(),
        userContactEmail: contactEmail.trim() || user?.email,
      });

      if (response.data?.success) {
        setStatusMessage({
          type: 'success',
          text: 'Aapka message successfully bhej diya gaya hai! Main isse check karke jaldi revert karunga.',
        });
        setSubject('');
        setMessage('');
      } else {
        setStatusMessage({
          type: 'error',
          text: response.data?.error || 'Message send karne me problem aayi. Direct mail option use karein.',
        });
      }
    } catch (err: any) {
      console.error('[Support Feedback Error]:', err);
      setStatusMessage({
        type: 'error',
        text: err.response?.data?.error || 'Message send nahi ho saka. Aap direct email button se bhi bhej sakte hain.',
      });
    } finally {
      setLoading(false);
    }
  };

  const directMailtoUrl = `mailto:${adminEmail}?subject=${encodeURIComponent(
    `[HomeMind ${type}] ${subject || 'Inquiry from ' + (user?.name || 'User')}`
  )}&body=${encodeURIComponent(
    `Hello Mihir,\n\nMessage: ${message || ''}\n\nFrom: ${user?.name || ''} (${user?.email || ''})\nHousehold: ${
      household?.name || ''
    }`
  )}`;

  return (
    <div className="space-y-6">
      {/* Hero Card */}
      <div className="p-6 rounded-2xl sm:rounded-3xl bg-gradient-to-br from-blue-600/10 via-purple-600/5 to-slate-900 border border-blue-500/20 text-left relative overflow-hidden shadow-2xs">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/10 border border-blue-500/20 text-blue-400 text-xs font-semibold">
              <Headphones className="w-3.5 h-3.5" />
              Direct Developer & Support Channel
            </div>
            <h2 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
              Feedback, Suggestions & Complaints
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 max-w-xl leading-relaxed">
              Aapki baat seedha mujh tak pahuchegi. Chahe koi naya feature suggest karna ho, koi complaint ho, feedback ho
              ya koi custom requirement ho—aap yahan se direct bhej sakte hain ya one-click email kar sakte hain.
            </p>
          </div>

          <div className="flex sm:flex-col gap-2 shrink-0">
            <SettingsStatusBadge label="Direct Response" variant="active" />
            <span className="text-[11px] text-slate-400 flex items-center gap-1 font-mono">
              <Clock className="w-3 h-3 text-emerald-400" /> &lt; 2-4 hr reply
            </span>
          </div>
        </div>
      </div>

      {/* Quick Direct Email Action Card */}
      <SettingsCard
        title="Direct Contact (Email)"
        description="Aap directly apne email client se bhi baat kar sakte hain"
      >
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-700/60">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-blue-600/10 text-blue-500 dark:text-blue-400 border border-blue-500/20">
              <Mail className="w-5 h-5" />
            </div>
            <div>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">Developer Direct Email</p>
              <a
                href={`mailto:${adminEmail}`}
                className="text-sm font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
              >
                {adminEmail}
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>

          <a
            href={directMailtoUrl}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm transition-all active:scale-[0.98]"
          >
            <Mail className="w-4 h-4" />
            Open Mail Client
          </a>
        </div>
      </SettingsCard>

      {/* Main In-App Submission Form */}
      <SettingsCard
        title="In-App Contact & Feedback Form"
        description="Yahan likhkar submit karein, message seedha verified email ke through deliver hoga"
      >
        <form onSubmit={handleSubmit} className="space-y-5">
          {/* Category Type Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
              Select Category (Aap kis baare me baat karna chahte hain?)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {typeOptions.map((opt) => {
                const Icon = opt.icon;
                const isSelected = type === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setType(opt.id)}
                    className={`p-3 rounded-xl border text-left transition-all flex flex-col justify-between gap-1.5 ${
                      isSelected
                        ? 'border-blue-500 bg-blue-500/10 dark:bg-blue-500/15 shadow-sm'
                        : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full">
                      <div className="flex items-center gap-2">
                        <Icon className={`w-4 h-4 ${isSelected ? 'text-blue-500' : 'text-slate-400'}`} />
                        <span className={`text-xs font-bold ${isSelected ? 'text-blue-600 dark:text-blue-400' : 'text-slate-700 dark:text-slate-200'}`}>
                          {opt.label}
                        </span>
                      </div>
                      {isSelected && <CheckCircle2 className="w-3.5 h-3.5 text-blue-500" />}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">
                      {opt.description}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Priority & Contact Email */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                Priority / Urgency
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as PriorityType)}
                className="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              >
                <option value="LOW">Low (General inquiry / suggestion)</option>
                <option value="MEDIUM">Medium (Standard feedback)</option>
                <option value="HIGH">High (Urgent bug / blocker)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                Your Contact Email (Revert paane ke liye)
              </label>
              <input
                type="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                placeholder="you@domain.com"
                className="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
          </div>

          {/* Subject */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              Subject / Short Title
            </label>
            <input
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="e.g. Budget module me monthly rollover hona chahiye..."
              className="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
          </div>

          {/* Message Textarea */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
              Detailed Description / Message <span className="text-rose-500">*</span>
            </label>
            <textarea
              rows={4}
              required
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Apna suggestion, complaint, ya requirement detail me likhein..."
              className="w-full p-3 text-xs sm:text-sm rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
          </div>

          {/* Status Message */}
          {statusMessage && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                statusMessage.type === 'success'
                  ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                  : 'bg-rose-500/10 border border-rose-500/20 text-rose-600 dark:text-rose-400'
              }`}
            >
              {statusMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}

          {/* Submit Action */}
          <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800">
            <span className="text-[11px] text-slate-400">
              Household ID: <code className="font-mono text-[10px]">{household?.id?.substring(0, 8)}...</code>
            </span>

            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold shadow-md transition-all active:scale-[0.98]"
            >
              {loading ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  Sending...
                </>
              ) : (
                <>
                  <Send className="w-3.5 h-3.5" />
                  Send Feedback & Message
                </>
              )}
            </button>
          </div>
        </form>
      </SettingsCard>
    </div>
  );
};
