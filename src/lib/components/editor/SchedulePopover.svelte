<script lang="ts">
	import { Calendar } from '@lucide/svelte';
	import { fly } from 'svelte/transition';
	import { minScheduleDatetime } from '#lib/domain/schedule-helpers.js';
	import { popoverFocus } from './popover-focus.js';

	interface Props {
		hasSchedule: boolean;
		scheduleMode: 'relative' | 'absolute';
		relativeValue: string;
		relativeUnit: 'hours' | 'days' | 'mins';
		schedDate: string;
		schedTime: string;
		minSchedDate: string;
		tzShort: string;
		clock: number;
		scheduleInPast: boolean;
		schedulePreview: string | null;
		disabled: boolean;
		onTouch: () => void;
		onApplyRelative: () => void;
		onConfirm: () => void;
	}

	let {
		hasSchedule,
		scheduleMode = $bindable(),
		relativeValue = $bindable(),
		relativeUnit = $bindable(),
		schedDate = $bindable(),
		schedTime = $bindable(),
		minSchedDate,
		tzShort,
		clock,
		scheduleInPast,
		schedulePreview,
		disabled,
		onTouch,
		onApplyRelative,
		onConfirm
	}: Props = $props();
</script>

<div
	data-testid="schedule-panel"
	class="absolute right-0 bottom-full z-40 mb-3 w-72 origin-bottom-right rounded-[1.5rem] border border-stone-200/80 bg-white/95 p-3 text-stone-900 shadow-[0_12px_40px_-12px_rgb(28_25_23/0.15)] backdrop-blur-xl"
	transition:fly={{ y: 10, duration: 250, opacity: 0 }}
	role="dialog"
	aria-label="Schedule post"
	use:popoverFocus
>
	<div class="flex items-center gap-2 px-2 pt-2 pb-3">
		<Calendar class="h-4 w-4 text-stone-900" />
		<h4 class="text-[14px] font-extrabold text-stone-900">
			{hasSchedule ? 'Reschedule' : 'Schedule post'}
		</h4>
	</div>

	<div class="mx-1 mb-4 flex rounded-lg bg-stone-100 p-1">
		<button
			type="button"
			class="flex-1 rounded-md py-1.5 text-[12px] font-bold transition-colors {scheduleMode ===
			'relative'
				? 'bg-white text-stone-900 shadow-sm'
				: 'text-stone-500 hover:text-stone-900'}"
			onclick={() => {
				scheduleMode = 'relative';
				onTouch();
				onApplyRelative();
			}}
		>
			Relative
		</button>
		<button
			type="button"
			class="flex-1 rounded-md py-1.5 text-[12px] font-bold transition-colors {scheduleMode ===
			'absolute'
				? 'bg-white text-stone-900 shadow-sm'
				: 'text-stone-500 hover:text-stone-900'}"
			onclick={() => {
				scheduleMode = 'absolute';
			}}
		>
			Specific date
		</button>
	</div>

	{#if scheduleMode === 'relative'}
		<div class="mb-4 flex flex-col gap-2 px-1" data-testid="schedule-offsets">
			<span class="text-[10px] font-bold tracking-widest text-stone-500 uppercase">Publish in</span>
			<label class="flex items-center gap-2">
				<input
					type="number"
					min="1"
					data-testid="schedule-offset-value"
					aria-label="Publish in amount"
					bind:value={relativeValue}
					oninput={() => {
						onTouch();
						onApplyRelative();
					}}
					class="w-20 rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-center text-[13px] font-bold text-stone-900 transition-colors focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
				/>
				<select
					data-testid="schedule-offset-unit"
					aria-label="Publish in unit"
					bind:value={relativeUnit}
					onchange={() => {
						onTouch();
						onApplyRelative();
					}}
					class="flex-1 appearance-none rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-[13px] font-bold text-stone-900 transition-colors focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
				>
					<option value="mins">Minutes</option>
					<option value="hours">Hours</option>
					<option value="days">Days</option>
				</select>
			</label>
		</div>
	{:else}
		<div class="mb-4 flex flex-col gap-2 px-1">
			<span class="text-[10px] font-bold tracking-widest text-stone-500 uppercase"
				>Publish at ({tzShort})</span
			>
			<!-- At the 16px a touch screen needs, the two pickers no longer fit
			     side by side in the popover. -->
			<div class="flex gap-2 pointer-coarse:flex-col">
				<div class="flex-1">
					<input
						type="date"
						data-testid="schedule-date"
						bind:value={schedDate}
						oninput={onTouch}
						min={minSchedDate}
						aria-label="Schedule date"
						class="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-[13px] font-bold text-stone-900 transition-colors focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
					/>
				</div>
				<div class="flex-1">
					<input
						type="time"
						data-testid="schedule-time"
						bind:value={schedTime}
						oninput={onTouch}
						min={schedDate === minSchedDate
							? minScheduleDatetime(new Date(clock)).slice(11, 16)
							: undefined}
						aria-label="Schedule time"
						class="w-full rounded-xl border border-stone-200 bg-stone-50 px-3 py-2 text-[13px] font-bold text-stone-900 transition-colors focus:border-stone-400 focus:bg-white focus:outline-none pointer-coarse:text-base"
					/>
				</div>
			</div>
		</div>
	{/if}

	{#if scheduleInPast}
		<p
			data-testid="schedule-past"
			class="mb-3 px-2 text-center text-[12px] font-bold text-amber-700"
		>
			Pick a time in the future
		</p>
	{:else if schedulePreview}
		<p
			data-testid="schedule-preview"
			class="mb-3 px-2 text-center text-[12px] font-bold text-stone-500"
		>
			Will publish {schedulePreview}
		</p>
	{/if}

	<button
		type="button"
		data-testid="schedule-confirm"
		class="w-full cursor-pointer rounded-full bg-stone-900 py-2.5 text-[13px] font-bold text-white shadow-sm transition-all hover:bg-stone-800 disabled:opacity-60"
		disabled={disabled || scheduleInPast}
		onclick={onConfirm}
	>
		{hasSchedule ? 'Update schedule' : 'Confirm schedule'}
	</button>
</div>
