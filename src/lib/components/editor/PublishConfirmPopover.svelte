<script lang="ts">
	import { Send } from '@lucide/svelte';
	import { fly } from 'svelte/transition';
	import { dialogFocus } from '#lib/components/dialog-focus.js';
	import { platformColorClass } from '#lib/components/platform-color.js';
	import { platformName } from '#lib/domain/platforms.js';
	import SocialIcon from '../SocialIcon.svelte';

	export interface ConfirmAccount {
		id: string;
		platform: string;
		displayName?: string | null;
		handle?: string | null;
	}

	interface Props {
		pendingAccounts: ConfirmAccount[];
		publishReplacesSchedule: boolean;
		unscheduledNames: string[];
		saving: boolean;
		canConfirm: boolean;
		skipAsk: boolean;
		onConfirm: () => void;
		onDismiss: () => void;
		onToggleSkipAsk: (checked: boolean) => void;
	}

	let {
		pendingAccounts,
		publishReplacesSchedule,
		unscheduledNames,
		saving,
		canConfirm,
		skipAsk,
		onConfirm,
		onDismiss,
		onToggleSkipAsk
	}: Props = $props();

	let publishNowBtn: HTMLButtonElement | null = $state(null);
</script>

<div
	class="absolute right-0 bottom-full z-40 mb-3 w-64 origin-bottom-right rounded-[1.5rem] border border-stone-200/80 bg-white/95 p-3 text-stone-900 shadow-[0_12px_40px_-12px_rgb(28_25_23/0.15)] backdrop-blur-xl"
	transition:fly={{ y: 10, duration: 250, opacity: 0 }}
	role="dialog"
	aria-label="Confirm post"
	use:dialogFocus={{
		onEscape: onDismiss,
		// Publishing is not destructive — the draft is saved — so
		// the confirm button is preferred. It is disabled while
		// the draft is still being saved, and the action falls
		// back to the first control that can take focus.
		initial: publishNowBtn
	}}
>
	<div class="px-2 pt-2 pb-4 text-center">
		<h4 class="mb-1 text-[14px] font-extrabold text-stone-900">Confirm post</h4>
		<p class="text-[12px] font-medium text-stone-500">
			Publishing to {pendingAccounts.length}
			{pendingAccounts.length === 1 ? 'account' : 'accounts'}{publishReplacesSchedule
				? ' now instead of at the scheduled time'
				: ''}.
		</p>
		{#if unscheduledNames.length}
			<p data-testid="publish-unschedules" class="mt-1 text-[12px] font-medium text-amber-700">
				{unscheduledNames.join(', ')}
				{unscheduledNames.length === 1 ? 'is' : 'are'} unchecked, so
				{unscheduledNames.length === 1 ? 'it' : 'they'} will be unscheduled.
			</p>
		{/if}
	</div>

	<div class="mb-4 flex justify-center -space-x-2" data-testid="publish-confirm-destinations">
		{#each pendingAccounts as account (account.id)}
			<div
				class="relative flex h-8 w-8 items-center justify-center rounded-full border-2 border-white bg-stone-50 shadow-sm"
				title="{platformName(account.platform)}: {account.displayName || account.handle}"
			>
				<SocialIcon
					platform={account.platform}
					className={`h-3.5 w-3.5 ${platformColorClass(account.platform)}`}
				/>
			</div>
		{/each}
	</div>

	<button
		type="button"
		bind:this={publishNowBtn}
		data-testid="confirm-dialog-ok"
		class="flex w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white shadow-sm transition-all hover:bg-stone-800 disabled:opacity-60"
		disabled={saving || !canConfirm}
		onclick={onConfirm}
	>
		{saving ? 'Saving…' : 'Publish now'}
		<Send class="h-3.5 w-3.5" />
	</button>
	<button
		type="button"
		class="mt-1 w-full rounded-full py-1.5 text-[12px] font-bold text-stone-500 transition-colors hover:text-stone-900"
		onclick={onDismiss}
	>
		Keep editing
	</button>
	<label
		class="mt-1 flex items-center justify-center gap-1.5 text-[11px] font-medium text-stone-500"
	>
		<input
			type="checkbox"
			checked={skipAsk}
			onchange={(e) => onToggleSkipAsk(e.currentTarget.checked)}
		/>
		Publish without asking next time
	</label>
</div>
