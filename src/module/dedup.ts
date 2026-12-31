/**
 * @file src/module/dedup.ts
 * deterministic value-based roll fingerprinting and bounded event deduplication for yugen-criticals.
 **/

/**
 * foundry re-instantiates message.rolls on chat message updates, which breaks weakset object-reference tracking;
 * value fingerprints survive serialization while still allowing genuine rerolls on the same chat card.
 **/
const MAX_TRACKED_KEYS = 2000;

const processed_roll_keys = new Set<string>( );
const triggered_event_keys = new Set<string>( );

const NON_ATTACK_ROLL_TYPES = new Set<string>( [
	'damage',
	'save',
	'check',
	'skill',
	'ability',
	'tool',
	'initiative',
	'concentration',
	'death',
	'hitdie'
] );

/**
 * inserts a key into a bounded fifo set to prevent unbounded session memory growth
 **/
const add_bounded_key = ( store : Set<string>, key : string ) : void =>
{
	if ( !key || store.has( key ) )
	{
		return;
	}

	if ( store.size >= MAX_TRACKED_KEYS )
	{
		const oldest = store.values( ).next( ).value;
		if ( oldest !== undefined )
		{
			store.delete( oldest );
		}
	}

	store.add( key );
};

/**
 * builds a serialization-stable fingerprint for a roll belonging to a chat message
 **/
export const build_roll_fingerprint = ( message_id : string, roll : any ) : string =>
{
	const cls = roll?.constructor?.name || 'Roll';
	const roll_type = String(
		roll?.options?.rollType ||
		roll?.options?.type ||
		roll?.options?.[ 'midi-qol' ]?.rollType ||
		''
	).toLowerCase( );
	const formula = String( roll?.formula || '' );
	const total = roll?.total !== undefined && roll?.total !== null ? String( roll.total ) : '';

	const dice_list = Array.isArray( roll?.dice ) ? roll.dice : [ ];
	const dice_sig = dice_list.map( ( die : any ) =>
	{
		const results = Array.isArray( die?.results ) ? die.results : [ ];
		const res_sig = results.map( ( entry : any ) =>
		{
			const active_bit = entry?.active !== false ? 1 : 0;
			const discarded_bit = entry?.discarded === true ? 1 : 0;
			const rerolled_bit = entry?.rerolled === true ? 1 : 0;
			return `${ entry?.result ?? '' }:${ active_bit }:${ discarded_bit }:${ rerolled_bit }`;
		} ).join( ',' );
		return `${ die?.faces ?? '' }[${ res_sig }]`;
	} ).join( '|' );

	return `${ message_id }|${ cls }|${ roll_type }|${ formula }|${ total }|${ dice_sig }`;
};

/**
 * checks if a roll fingerprint has already been evaluated
 **/
export const has_processed_roll = ( key : string ) : boolean =>
{
	return processed_roll_keys.has( key );
};

/**
 * marks a roll fingerprint as evaluated
 **/
export const mark_processed_roll = ( key : string ) : void =>
{
	add_bounded_key( processed_roll_keys, key );
};

/**
 * checks if an animation event id has already been triggered locally or via socket
 **/
export const has_triggered_event = ( event_id : string ) : boolean =>
{
	return triggered_event_keys.has( event_id );
};

/**
 * marks an animation event id as triggered
 **/
export const mark_triggered_event = ( event_id : string ) : void =>
{
	add_bounded_key( triggered_event_keys, event_id );
};

/**
 * determines whether a roll should be ignored as a damage roll or non-attack roll on a merged card
 **/
export const is_non_attack_roll = ( roll : any, allow_any_roll : boolean ) : boolean =>
{
	if ( !roll || typeof roll !== 'object' )
	{
		return true;
	}

	const cls = roll.constructor?.name || '';
	const opt_type = String( roll.options?.type || '' ).toLowerCase( );
	const opt_roll_type = String( roll.options?.rollType || '' ).toLowerCase( );
	const midi_roll_type = String( roll.options?.[ 'midi-qol' ]?.rollType || '' ).toLowerCase( );

	if (
		cls === 'DamageRoll' ||
		opt_type === 'damage' ||
		opt_roll_type === 'damage' ||
		midi_roll_type.includes( 'damage' )
	)
	{
		return true;
	}

	if ( !allow_any_roll )
	{
		if ( opt_roll_type && NON_ATTACK_ROLL_TYPES.has( opt_roll_type ) )
		{
			return true;
		}

		if ( opt_type && NON_ATTACK_ROLL_TYPES.has( opt_type ) )
		{
			return true;
		}
	}

	return false;
};

/**
 * determines whether a chat message update diff can introduce a new roll or attack classification
 **/
export const should_process_message_update = ( changes : any ) : boolean =>
{
	if ( !changes || typeof changes !== 'object' )
	{
		return false;
	}

	if ( Object.prototype.hasOwnProperty.call( changes, 'rolls' ) )
	{
		return true;
	}

	if (
		changes.flags?.dnd5e?.roll !== undefined ||
		changes.flags?.[ 'midi-qol' ]?.hasAttack !== undefined ||
		Object.prototype.hasOwnProperty.call( changes, 'flags.dnd5e.roll' ) ||
		Object.prototype.hasOwnProperty.call( changes, 'flags.dnd5e.roll.type' ) ||
		Object.prototype.hasOwnProperty.call( changes, 'flags.midi-qol.hasAttack' )
	)
	{
		return true;
	}

	return false;
};

/**
 * pre-seeds processed roll fingerprints for all existing chat messages at startup so reloads cannot replay old cards
 **/
export const seed_existing_messages = ( messages : Iterable<any> | null | undefined ) : number =>
{
	if ( !messages )
	{
		return 0;
	}

	let seeded = 0;
	for ( const message of messages )
	{
		if ( !message?.id || !Array.isArray( message.rolls ) || message.rolls.length === 0 )
		{
			continue;
		}

		for ( const roll of message.rolls )
		{
			const key = build_roll_fingerprint( message.id, roll );
			mark_processed_roll( key );
			mark_triggered_event( `${ key }:critical` );
			mark_triggered_event( `${ key }:fumble` );
			seeded++;
		}
	}

	return seeded;
};

/**
 * clears internal deduplication stores for isolated unit testing
 **/
export const reset_dedup_state = ( ) : void =>
{
	processed_roll_keys.clear( );
	triggered_event_keys.clear( );
};
