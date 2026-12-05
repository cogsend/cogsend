<script lang="ts">
	import { Check } from '@lucide/svelte';
	import { slide } from 'svelte/transition';
	import { accountLabel, displayHandle, platformName } from '#lib/domain/platforms.js';
	import AccountAvatar from '../AccountAvatar.svelte';
	import { popoverFocus } from './popover-focus.js';

	export interface PickerAccount {
		id: string;
		platform: string;
		displayName?: string | null;
		handle?: string | null;
		avatarUrl?: string | null;
		status?: string | null;
	}

	interface Props {
		accounts: PickerAccount[];
		selected: Set<string>;
		fitErrorPlatforms: Set<string>;
		reconnecting: string | null;
		onClear: () => void;
		onToggle: (id: string) => void;
		onSelectOnly: (id: string) => void;
		onReconnect: (id: string) => void;
	}

	let {
		accounts,
		selected,
		fitErrorPlatforms,
		reconnecting,
		onClear,
		onToggle,
		onSelectOnly,
		onReconnect
	}: Props = $props();
</script>

<div
	class="absolute bottom-full left-0 z-40 mb-3 w-72 rounded-[1.5rem] border border-stone-200/80 bg-white p-2 shadow-[0_16px_40px_-12px_rgb(28_25_23/0.15)]"
	transition:slide={{ duration: 200 }}
	role="dialog"
	aria-label="Accounts"
	use:popoverFocus
>
	<div class="mb-2 flex items-center justify-between border-b border-stone-100 px-3 py-2">
		<span class="text-[11px] font-bold tracking-widest text-stone-500 uppercase">Accounts</span>
		<button
			type="button"
			onclick={onClear}
			disabled={selected.size === 0}
			class="rounded-md bg-stone-100 px-2.5 py-1 text-[11px] font-bold text-stone-700 transition hover:bg-stone-200 hover:text-stone-900 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-stone-100 disabled:hover:text-stone-700"
		>
			Clear all
		</button>
	</div>

	<div class="max-h-[40vh] space-y-1 overflow-y-auto px-1 pb-2">
		{#each accounts as account (account.id)}
			{@const isSelected = selected.has(account.id)}
			{@const needsReconnect = account.status && account.status !== 'active'}
			<div
				class="group flex w-full items-center gap-1 rounded-xl px-2 py-1.5 transition-colors {isSelected
					? 'bg-stone-50/80'
					: 'hover:bg-stone-50/50'}"
			>
				<!-- An account that cannot post is never newly picked, but one
				     already picked stays clickable so it can be unchecked. -->
				<button
					type="button"
					class="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-not-allowed disabled:opacity-60"
					onclick={() => onToggle(account.id)}
					disabled={!!needsReconnect && !isSelected}
					aria-pressed={isSelected}
					title={`${platformName(account.platform)}: ${account.displayName || account.handle || ''}`}
				>
					<span class="relative shrink-0">
						<AccountAvatar
							platform={account.platform}
							handle={account.handle}
							displayName={account.displayName}
							avatarUrl={account.avatarUrl}
							size={24}
							title={accountLabel(account.displayName, account.handle) || undefined}
						/>
						{#if isSelected && fitErrorPlatforms.has(account.platform)}
							<span
								class="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-red-500 ring-2 ring-white"
								data-fit="error"
								aria-hidden="true"
							></span>
							<span class="sr-only">(can't take this media)</span>
						{/if}
					</span>
					<span
						class="min-w-0 flex-1 truncate text-[13px] font-bold {isSelected
							? 'text-stone-900'
							: 'text-stone-600'}"
					>
						{account.displayName || displayHandle(account.handle) || platformName(account.platform)}
					</span>
					{#if needsReconnect}
						<span class="shrink-0 text-[11px] font-bold text-red-500">needs reconnect</span>
					{/if}
					<span
						aria-hidden="true"
						class="flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors {isSelected
							? 'border-stone-900 bg-stone-900 text-white'
							: 'border-stone-200 text-transparent'}"
					>
						<Check class="h-3 w-3" />
					</span>
				</button>
				<div class="flex shrink-0 items-center gap-2">
					{#if needsReconnect}
						<button
							type="button"
							onclick={() => onReconnect(account.id)}
							disabled={reconnecting === account.id}
							class="text-[11px] font-bold text-stone-900 underline"
						>
							{reconnecting === account.id ? 'Checking…' : 'Reconnect'}
						</button>
					{/if}
					{#if !needsReconnect && accounts.length > 1}
						<button
							type="button"
							onclick={() => onSelectOnly(account.id)}
							title={`Post only to ${account.displayName || account.handle || platformName(account.platform)}`}
							aria-label={`Select only ${account.displayName || account.handle || platformName(account.platform)}`}
							class="rounded bg-stone-200 px-2 py-0.5 text-[10px] font-bold text-stone-600 shadow-sm transition hover:bg-stone-300 sm:pointer-events-none sm:opacity-0 sm:group-focus-within:pointer-events-auto sm:group-focus-within:opacity-100 sm:group-hover:pointer-events-auto sm:group-hover:opacity-100 sm:focus-visible:pointer-events-auto sm:focus-visible:opacity-100"
						>
							ONLY
						</button>
					{/if}
				</div>
			</div>
		{/each}
		{#if accounts.length === 0}
			<div class="px-3 py-4 text-center">
				<p class="text-[13px] font-bold text-stone-900">Connect an account first</p>
				<p class="mt-1 text-[12px] font-medium text-stone-500">Add one, then come back to write.</p>
				<a
					href="/accounts"
					class="mt-3 inline-flex rounded-full bg-stone-900 px-4 py-2 text-[12px] font-bold text-white"
					>Open accounts</a
				>
			</div>
		{/if}
	</div>
</div>
