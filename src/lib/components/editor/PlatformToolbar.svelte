<script lang="ts">
	import { Check, Link2Off, Plus, Settings } from '@lucide/svelte';
	import { slide } from 'svelte/transition';
	import { platformColorClass } from '#lib/components/platform-color.js';
	import {
		accountLabel,
		displayHandle,
		platformName,
		type PlatformId
	} from '#lib/domain/platforms.js';
	import {
		MASTO_VISIBILITIES,
		MASTO_VISIBILITY_LABELS,
		type MastoVisibility
	} from '#lib/domain/profile-settings.js';
	import { THREADS_TOPIC_MAX_CHARS } from '#lib/domain/threads-topic.js';
	import { YOUTUBE_MAX_TITLE_CHARS } from '#lib/domain/validation/text.js';
	import AccountAvatar from '../AccountAvatar.svelte';
	import SharePreview from '../SharePreview.svelte';
	import SocialIcon from '../SocialIcon.svelte';

	export interface ToolbarAccount {
		id: string;
		platform: string;
		displayName?: string | null;
		handle?: string | null;
		avatarUrl?: string | null;
	}

	export interface PlatformTabItem {
		platform: PlatformId;
		label: string;
		hasError: boolean;
	}

	interface Props {
		activeTab: 'global' | PlatformId;
		platformTabs: PlatformTabItem[];
		overrideCandidates: ToolbarAccount[];
		canAddOverride: boolean;
		editLocked: boolean;
		isAddOverrideOpen: boolean;
		showPostOptions: boolean;
		isPostOptionsOpen: boolean;
		postOptionsError: boolean;
		postOptionsSummary: string;
		showMastoOptions: boolean;
		showThreadsOptions: boolean;
		showYoutubeOptions: boolean;
		mastoVisibility: MastoVisibility;
		mastoCW: string;
		threadsTopic: string;
		threadsTopicLength: number;
		threadsTopicError: string | null;
		threadsPostCount: number;
		youtubeTitle: string;
		youtubeTitleLength: number;
		youtubeTitleError: string | null;
		youtubePrivacy: 'public' | 'unlisted' | 'private';
		canShare: boolean;
		draftId: string | null;
		saveIndicator: 'saving' | 'saved' | 'failed' | null;
		saving: boolean;
		onSelectTab: (tab: 'global' | PlatformId) => void;
		onResetToGlobal: (platform: PlatformId) => void;
		onAddOverride: (accountId: string) => void;
		onMastoVisibilityChange: (value: MastoVisibility) => void;
		onMastoCWInput: (value: string) => void;
		onThreadsTopicInput: (value: string) => void;
		onYoutubeTitleInput: (value: string) => void;
		onYoutubePrivacyChange: (value: 'public' | 'unlisted' | 'private') => void;
		ensureSaved: () => Promise<string | null>;
		onRetrySave: () => void;
	}

	let {
		activeTab,
		platformTabs,
		overrideCandidates,
		canAddOverride,
		editLocked,
		isAddOverrideOpen = $bindable(),
		showPostOptions,
		isPostOptionsOpen = $bindable(),
		postOptionsError,
		postOptionsSummary,
		showMastoOptions,
		showThreadsOptions,
		showYoutubeOptions,
		mastoVisibility,
		mastoCW,
		threadsTopic,
		threadsTopicLength,
		threadsTopicError,
		threadsPostCount,
		youtubeTitle,
		youtubeTitleLength,
		youtubeTitleError,
		youtubePrivacy,
		canShare,
		draftId,
		saveIndicator,
		saving,
		onSelectTab,
		onResetToGlobal,
		onAddOverride,
		onMastoVisibilityChange,
		onMastoCWInput,
		onThreadsTopicInput,
		onYoutubeTitleInput,
		onYoutubePrivacyChange,
		ensureSaved,
		onRetrySave
	}: Props = $props();
</script>

<!-- Platform Tabs (Always visible) -->
<div class="relative mb-8 flex flex-wrap items-center gap-2 pt-2">
	<!-- Global Tab -->
	<button
		type="button"
		data-testid="editor-tab-global"
		aria-pressed={activeTab === 'global'}
		class="flex items-center gap-2 rounded-full px-3 py-1.5 text-[12px] font-bold whitespace-nowrap transition-all {activeTab ===
		'global'
			? 'bg-stone-900 text-white shadow-md'
			: 'border border-stone-200/80 bg-white text-stone-500 hover:border-stone-300 hover:text-stone-900 hover:shadow-sm'}"
		onclick={() => onSelectTab('global')}
	>
		Global
	</button>

	<!-- Active Overrides -->
	{#each platformTabs as tab (tab.platform)}
		<div
			class="flex items-center gap-2 rounded-full px-3 py-1.5 text-[12px] font-bold whitespace-nowrap transition-all {activeTab ===
			tab.platform
				? 'bg-stone-900 text-white shadow-md'
				: 'border border-stone-200/80 bg-white text-stone-500 hover:border-stone-300 hover:text-stone-900 hover:shadow-sm'}"
		>
			<button
				type="button"
				data-testid="editor-tab-{tab.platform}"
				class="flex items-center gap-2"
				aria-pressed={activeTab === tab.platform}
				onclick={() => onSelectTab(tab.platform)}
			>
				<SocialIcon
					platform={tab.platform}
					className={`h-3.5 w-3.5 ${activeTab === tab.platform ? '' : platformColorClass(tab.platform)}`}
				/>
				{tab.label}
			</button>
			{#if tab.hasError}
				<div
					class="ml-0.5 h-2 w-2 rounded-full border-2 border-white bg-red-500"
					title="Character limit exceeded"
					role="img"
					aria-label={`${platformName(tab.platform)} over character limit`}
				></div>
			{/if}
			<!-- Shown even when the copy is over the limit: resetting is one way to fix it. -->
			{#if !editLocked}
				<button
					type="button"
					data-testid="reset-platform-tab"
					class="-mr-1.5 ml-0.5 flex items-center justify-center rounded-full p-1 transition-colors {activeTab ===
					tab.platform
						? 'text-stone-300 hover:bg-stone-700 hover:text-white'
						: 'text-stone-500 hover:bg-stone-100 hover:text-stone-900'}"
					title="Unlinked from Global. Click to re-sync."
					aria-label={`Reset ${platformName(tab.platform)} to Global text`}
					onclick={() => onResetToGlobal(tab.platform)}
				>
					<Link2Off class="h-3 w-3" />
				</button>
			{/if}
		</div>
	{/each}

	<!-- Add Override Dropdown -->
	{#if canAddOverride && !editLocked}
		<div class="mx-1 hidden h-4 w-px bg-stone-200 sm:block"></div>
		<div class="override-dropdown-container relative">
			<button
				type="button"
				data-testid="add-override-toggle"
				class="flex items-center gap-1.5 rounded-full border border-dashed border-stone-200 px-3 py-1.5 text-[12px] font-bold whitespace-nowrap text-stone-500 transition-colors hover:border-stone-300 hover:bg-stone-100 hover:text-stone-900"
				onclick={(e) => {
					e.stopPropagation();
					isAddOverrideOpen = !isAddOverrideOpen;
				}}
			>
				<Plus class="h-3 w-3" /> Add override...
			</button>

			{#if isAddOverrideOpen}
				<div
					class="absolute top-full left-0 z-40 mt-2 w-48 rounded-[1rem] border border-stone-200/80 bg-white p-2 shadow-[0_16px_40px_-12px_rgb(28_25_23/0.15)]"
					transition:slide={{ duration: 150 }}
				>
					<div class="mb-1 px-2 py-1">
						<span class="text-[10px] font-bold tracking-widest text-stone-500 uppercase">
							Select account
						</span>
					</div>
					{#each overrideCandidates as account (account.id)}
						<button
							type="button"
							class="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-stone-50"
							onclick={() => onAddOverride(account.id)}
						>
							<AccountAvatar
								platform={account.platform}
								handle={account.handle}
								displayName={account.displayName}
								avatarUrl={account.avatarUrl}
								size={24}
								title={accountLabel(account.displayName, account.handle) || undefined}
							/>
							<span class="truncate text-[12px] font-bold text-stone-700">
								{account.displayName ||
									displayHandle(account.handle) ||
									platformName(account.platform)}
							</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	{#if showPostOptions && !editLocked}
		<div class="mx-1 hidden h-4 w-px bg-stone-200 sm:block"></div>
		<!-- Below sm the popover spans the toolbar, so a chip at the end of a row cannot push it off screen. -->
		<div class="post-options-container min-w-0 sm:relative" data-testid="post-options">
			<button
				type="button"
				data-testid="post-options-toggle"
				aria-expanded={isPostOptionsOpen}
				class="flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-bold whitespace-nowrap transition-colors hover:border-stone-300 hover:bg-stone-100 hover:text-stone-900 {postOptionsError
					? 'border-red-300 text-red-600'
					: 'border-stone-200 text-stone-500'}"
				onclick={() => (isPostOptionsOpen = !isPostOptionsOpen)}
			>
				<Settings class="h-3 w-3 shrink-0" /> Options
				{#if postOptionsSummary}
					<span class="max-w-[12rem] truncate font-medium" data-testid="post-options-summary">
						· {postOptionsSummary}
					</span>
				{/if}
			</button>

			{#if isPostOptionsOpen}
				<div
					class="absolute top-full right-0 left-0 z-40 mt-2 flex flex-col gap-3 rounded-[1rem] border border-stone-200/80 bg-white p-3 shadow-[0_16px_40px_-12px_rgb(28_25_23/0.15)] sm:right-auto sm:w-64"
					transition:slide={{ duration: 150 }}
				>
					{#if showMastoOptions}
						<section class="flex flex-col gap-3" data-testid="masto-options">
							<h3 class="text-[10px] font-bold tracking-widest text-stone-500 uppercase">
								Mastodon
							</h3>
							<label class="flex flex-col gap-1.5 text-[11px] font-bold text-stone-500">
								Visibility
								<select
									data-testid="masto-visibility"
									value={mastoVisibility}
									onchange={(e) =>
										onMastoVisibilityChange(e.currentTarget.value as MastoVisibility)}
									class="rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-[12px] font-bold text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
								>
									{#each MASTO_VISIBILITIES as visibility (visibility)}
										<option value={visibility}>{MASTO_VISIBILITY_LABELS[visibility]}</option>
									{/each}
								</select>
							</label>
							<label class="flex flex-col gap-1.5 text-[11px] font-bold text-stone-500">
								Content warning
								<input
									type="text"
									data-testid="masto-cw"
									value={mastoCW}
									placeholder="Optional"
									aria-label="Content warning (optional)"
									oninput={(e) => onMastoCWInput(e.currentTarget.value)}
									class="w-full rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5 text-[12px] font-medium text-stone-900 placeholder:text-stone-500 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
								/>
							</label>
						</section>
					{/if}

					{#if showMastoOptions && showThreadsOptions}
						<hr class="border-stone-100" />
					{/if}

					{#if showThreadsOptions}
						<section data-testid="threads-options">
							<h3 class="mb-3 text-[10px] font-bold tracking-widest text-stone-500 uppercase">
								Threads
							</h3>
							<label class="flex flex-col gap-1.5 text-[11px] font-bold text-stone-500">
								Topic tag
								<input
									type="text"
									data-testid="threads-topic"
									value={threadsTopic}
									placeholder="Optional"
									aria-label="Topic tag (optional)"
									aria-invalid={threadsTopicError !== null}
									aria-describedby={threadsTopicError ? 'threads-topic-error' : undefined}
									oninput={(e) => onThreadsTopicInput(e.currentTarget.value)}
									class="w-full rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5 text-[12px] font-medium text-stone-900 placeholder:text-stone-500 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
								/>
							</label>
							<div class="mt-1.5 flex flex-col gap-1 text-[11px] font-medium text-stone-500">
								<p
									class="self-end {threadsTopicLength > THREADS_TOPIC_MAX_CHARS
										? 'text-red-600'
										: ''}"
									data-testid="threads-topic-count"
								>
									{threadsTopicLength}/{THREADS_TOPIC_MAX_CHARS}
								</p>
								{#if threadsTopicError}
									<p
										id="threads-topic-error"
										data-testid="threads-topic-error"
										class="text-red-600"
										role="alert"
									>
										{threadsTopicError}
									</p>
								{/if}
								{#if threadsPostCount > 1}
									<p data-testid="threads-topic-first-post">Applies to the first post.</p>
								{/if}
							</div>
						</section>
					{/if}

					{#if (showMastoOptions || showThreadsOptions) && showYoutubeOptions}
						<hr class="border-stone-100" />
					{/if}

					{#if showYoutubeOptions}
						<section class="space-y-3" data-testid="youtube-options">
							<h3 class="text-[10px] font-bold tracking-widest text-stone-500 uppercase">
								YouTube
							</h3>
							<label class="flex flex-col gap-1.5 text-[11px] font-bold text-stone-500">
								Video title
								<input
									type="text"
									data-testid="youtube-title"
									value={youtubeTitle}
									placeholder="Defaults to first line of post"
									aria-label="YouTube video title (optional)"
									aria-invalid={youtubeTitleError !== null}
									aria-describedby={youtubeTitleError ? 'youtube-title-error' : undefined}
									oninput={(e) => onYoutubeTitleInput(e.currentTarget.value)}
									class="w-full rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5 text-[12px] font-medium text-stone-900 placeholder:text-stone-500 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
								/>
							</label>
							<div class="flex flex-col gap-1 text-[11px] font-medium text-stone-500">
								<p
									class="self-end {youtubeTitleLength > YOUTUBE_MAX_TITLE_CHARS
										? 'text-red-600'
										: ''}"
									data-testid="youtube-title-count"
								>
									{youtubeTitleLength}/{YOUTUBE_MAX_TITLE_CHARS}
								</p>
								{#if youtubeTitleError}
									<p
										id="youtube-title-error"
										data-testid="youtube-title-error"
										class="text-red-600"
										role="alert"
									>
										{youtubeTitleError}
									</p>
								{/if}
							</div>
							<label class="flex flex-col gap-1.5 text-[11px] font-bold text-stone-500">
								Visibility
								<select
									data-testid="youtube-privacy"
									value={youtubePrivacy}
									onchange={(e) =>
										onYoutubePrivacyChange(
											e.currentTarget.value as 'public' | 'unlisted' | 'private'
										)}
									class="w-full rounded-lg border border-stone-200 bg-stone-50 px-3 py-1.5 text-[12px] font-medium text-stone-900 focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
								>
									<option value="public">Public</option>
									<option value="unlisted">Unlisted</option>
									<option value="private">Private</option>
								</select>
							</label>
						</section>
					{/if}
				</div>
			{/if}
		</div>
	{/if}

	{#if canShare}
		<div class="ml-auto">
			<SharePreview {draftId} {ensureSaved} />
		</div>
	{/if}
	{#if saveIndicator}
		<p
			data-testid="save-status"
			title="Saves as you type · ⌘/Ctrl + S saves now"
			class="{canShare
				? ''
				: 'ml-auto'} flex items-center gap-1 text-[12px] font-bold whitespace-nowrap {saveIndicator ===
			'failed'
				? 'text-red-600'
				: 'text-stone-500'}"
		>
			{#if saveIndicator === 'failed'}
				Not saved ·
				<button
					type="button"
					disabled={saving}
					onclick={onRetrySave}
					class="-my-3 inline-flex min-h-11 items-center underline-offset-2 hover:underline disabled:opacity-50"
				>
					Retry
				</button>
			{:else if saveIndicator === 'saving'}
				Saving…
			{:else}
				<Check class="h-3.5 w-3.5" /> Saved
			{/if}
		</p>
	{/if}
</div>
