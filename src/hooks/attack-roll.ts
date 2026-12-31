/**
 * @file src/hooks/attack-roll.ts
 * hooks into dnd5e chat messages to trigger critical hit animations.
 * customized by yugen. to integrate with the activities framework and dice so nice.
 **/

import { CriticalAnimation } from '../module/critical-animation.js';
import {
	build_roll_fingerprint,
	has_processed_roll,
	has_triggered_event,
	is_non_attack_roll,
	mark_processed_roll,
	mark_triggered_event,
	should_process_message_update
} from '../module/dedup.js';
import { debug_log } from '../module/utils.js';
import { mark_recent_crit } from './finisher.js';

/**
 * consolidate dnd5e animation triggers to execute on the message author client, filter out non-attack rolls, deduplicate across chat updates, and respect secret/blind roll visibility settings
 **/
export const attack_roll_hook = ( ) =>
{
	/** listen for new chat messages to capture rolls that have been generated **/
	Hooks.on( 'createChatMessage', ( message : any ) =>
	{
		process_message_rolls( message );
	} );

	/** listen for chat message updates that add rolls or attack flags from automation modules **/
	Hooks.on( 'updateChatMessage', ( message : any, changes : any ) =>
	{
		if ( !should_process_message_update( changes ) )
		{
			return;
		}

		process_message_rolls( message );
	} );
};

/**
 * checks whether a private or blind roll can be viewed by any other active client
 **/
const has_other_authorized_viewer = ( message : any ) : boolean =>
{
	const current_user_id = ( game as any ).user?.id;
	const users = ( game as any ).users;
	const has_other_gm = users?.some( ( u : any ) =>
	{
		return u.active && u.isGM && u.id !== current_user_id;
	} ) ?? false;

	const is_whisper = Array.isArray( message.whisper ) && message.whisper.length > 0;
	if ( is_whisper )
	{
		const has_other_recipient = message.whisper.some( ( id : string ) =>
		{
			return id !== current_user_id;
		} );
		return has_other_recipient || has_other_gm;
	}

	if ( message.blind )
	{
		return has_other_gm;
	}

	return true;
};

/**
 * processes a chat message to find and trigger critical or fumble animations
 **/
const process_message_rolls = ( message : any ) =>
{
	try
	{
		if ( !message?.id )
		{
			return;
		}

		/** pf2e messages are handled exclusively by pf2e.ts to prevent duplicate triggers **/
		if ( ( game as any ).system?.id === 'pf2e' )
		{
			return;
		}

		if ( !message.rolls || message.rolls.length === 0 )
		{
			return;
		}

		/**
		 * only process rolls created by the current user to prevent duplicate triggers across clients
		 **/
		if ( !message.isAuthor )
		{
			return;
		}

		/** retrieve setting for hiding private rolls **/
		const hide_private = ( game as any ).settings.get( 'yugen-criticals', 'hide-private-rolls' );
		if ( hide_private )
		{
			/**
			 * check if the current user should see the message rolls (handles secret and blind rolls)
			 **/
			const is_whisper = message.whisper && message.whisper.length > 0;
			if ( is_whisper )
			{
				const is_recipient = message.whisper.includes( ( game as any ).user.id );
				const is_author = message.author?.id === ( game as any ).user.id;
				if ( !is_recipient && !is_author && !( game as any ).user.isGM )
				{
					return;
				}
			}

			/**
			 * blind rolls should only be visible to gms
			 **/
			if ( message.blind && !( game as any ).user.isGM )
			{
				return;
			}
		}

		debug_log( 'processing chat message:', message.id );

		/**
		 * ignore initiative rolls to prevent yugen-criticals from incorrectly playing critical hit animations during combat entry
		 **/
		const is_initiative = message.flags?.dnd5e?.roll?.type === 'initiative';
		if ( is_initiative )
		{
			debug_log( 'ignored message because it is an initiative roll:', message.id );
			return;
		}

		/**
		 * determine if the message is a valid attack roll
		 **/
		const supported_systems = [
			'dnd5e',
			'pf2e'
		];
		const is_unsupported = !supported_systems.includes( ( game as any ).system?.id );

		const is_attack =
			message.flags?.dnd5e?.roll?.type === 'attack' ||
			!!message.flags?.[ 'midi-qol' ]?.hasAttack ||
			message.rolls?.some( ( r : any ) =>
			{
				return r.options?.type === 'attack' || r.options?.rollType === 'attack';
			} ) ||
			( is_unsupported && message.rolls?.some( ( r : any ) =>
			{
				return r.dice?.some( ( d : any ) =>
				{
					return d.faces === 20;
				} );
			} ) );

		/** retrieve setting for showing all critical hits **/
		const always_crit = ( game as any ).settings.get( 'yugen-criticals', 'always-show-crit' );

		/** retrieve setting for showing all fumble failures **/
		const always_fumble = ( game as any ).settings.get( 'yugen-criticals', 'always-show-fumble' );

		/**
		 * only process if it is a valid attack roll, or if always show crit/fumble is active on any roll
		 **/
		if ( !is_attack && !always_crit && !always_fumble )
		{
			debug_log( 'ignored message because it is not an attack roll and always-show is disabled:', message.id );
			return;
		}

		/** fetch actor by id if speaker actor is defined **/
		const actor = message.actor || ( message.speaker?.actor ? ( game as any ).actors.get( message.speaker.actor ) : null );
		if ( !actor )
		{
			debug_log( 'ignored message because no actor could be resolved:', message.id );
			return;
		}

		/** retrieve setting for ignoring discarded d20 dice **/
		const ignore_discarded = ( game as any ).settings.get( 'yugen-criticals', 'ignore-discarded-dice' );

		/** retrieve setting for ignoring multi dice pools **/
		const ignore_multi = ( game as any ).settings.get( 'yugen-criticals', 'ignore-multi-dice' );

		/** retrieve setting for showing animations locally only **/
		const user_only = ( game as any ).settings.get( 'yugen-criticals', 'user-only' );

		const allow_any_roll = Boolean( always_crit || always_fumble );
		const candidate_rolls : Array<{ roll : any; key : string }> = [ ];

		/**
		 * collect unseen eligible rolls by deterministic fingerprint so chat message updates cannot replay prior rolls
		 **/
		for ( const roll of message.rolls )
		{
			const roll_key = build_roll_fingerprint( message.id, roll );
			if ( has_processed_roll( roll_key ) )
			{
				continue;
			}

			mark_processed_roll( roll_key );

			if ( is_non_attack_roll( roll, allow_any_roll ) )
			{
				continue;
			}

			candidate_rolls.push( {
				roll,
				key: roll_key
			} );
		}

		if ( candidate_rolls.length === 0 )
		{
			debug_log( 'ignored message because all eligible rolls were already processed:', message.id );
			return;
		}

		let type : 'critical' | 'fumble' | null = null;
		let matching_key = '';

		/**
		 * find the first unprocessed eligible roll with a natural critical or fumble
		 **/
		for ( const candidate of candidate_rolls )
		{
			const roll_type = check_single_roll( candidate.roll, actor, { ignore_discarded, ignore_multi } );
			if ( roll_type )
			{
				type = roll_type;
				matching_key = candidate.key;
				break;
			}
		}

		const is_natural = type !== null;

		/**
		 * fallback to always show options if no natural result was detected
		 **/
		if ( !type )
		{
			const first_candidate = candidate_rolls[ 0 ];
			if ( first_candidate )
			{
				if ( always_crit )
				{
					type = 'critical';
					matching_key = first_candidate.key;
				}
				else if ( always_fumble )
				{
					type = 'fumble';
					matching_key = first_candidate.key;
				}
			}
		}

		if ( !type || !matching_key )
		{
			debug_log( 'ignored message because no new or matching critical/fumble rolls were found. candidate count:', candidate_rolls.length );
			return;
		}

		const event_id = `${ matching_key }:${ type }`;
		if ( has_triggered_event( event_id ) )
		{
			debug_log( 'ignored duplicate trigger for event:', event_id );
			return;
		}

		mark_triggered_event( event_id );

		let damage_type = '';

		/**
		 * attempt to resolve damage type from the rolled item
		 **/
		const item_uuid = message.flags?.dnd5e?.roll?.itemUuid || message.flags?.dnd5e?.itemUuid;
		if ( typeof item_uuid === 'string' )
		{
			/** retrieve document by uuid synchronously **/
			const item : any = ( fromUuidSync as any )( item_uuid );
			if ( item )
			{
				damage_type = item.system?.damage?.parts?.[ 0 ]?.[ 1 ] || damage_type;
			}
		}

		debug_log( 'triggering local animation:', {
			actor: actor.name,
			type,
			damage_type,
			is_natural,
			is_attack,
			event_id
		} );

		/** check if dice so nice module is active **/
		const is_dsn_active = ( game as any ).modules.get( 'dice-so-nice' )?.active && ( game as any ).dice3d?.isEnabled?.( );
		if ( is_dsn_active )
		{
			debug_log( 'queueing animation (dice so nice is active):', message.id );
			CriticalAnimation.queue_animation( message.id, actor, type, damage_type );
		}
		else
		{
			debug_log( 'showing animation immediately (dice so nice is inactive or client-disabled)' );
			void CriticalAnimation.show_animation( actor, type, damage_type );
		}

		if ( type === 'critical' )
		{
			mark_recent_crit( );
		}

		/**
		 * broadcast to other clients unless restricted to user-only or private to the current user alone
		 **/
		const can_broadcast = !user_only && is_natural && ( !hide_private || has_other_authorized_viewer( message ) );
		if ( can_broadcast )
		{
			const socket_data = {
				actor_uuid: actor.uuid,
				type: type,
				damage_type: damage_type,
				sender_id: ( game as any ).user.id,
				roll_id: message.id,
				event_id: event_id
			};

			debug_log( 'broadcasting animation to other clients via socket:', socket_data );

			/** emit critical animation socket event to all clients **/
			( game as any ).socket.emit( 'module.yugen-criticals', socket_data );
		}
	}
	catch ( error )
	{
		console.warn( 'yugen-criticals | error in process_message_rolls:', error );
	}
};

/**
 * checks if any of the provided arguments represent a critical hit or a fumble
 **/
const check_single_roll = (
	roll : any,
	actor : any,
	options : { ignore_discarded : boolean; ignore_multi : boolean }
) : 'critical' | 'fumble' | null =>
{
	if ( !roll || typeof roll !== 'object' )
	{
		return null;
	}

	/**
	 * ignore damage rolls to prevent double triggering on damage
	 **/
	if ( is_non_attack_roll( roll, true ) )
	{
		return null;
	}

	/** retrieve custom threshold type flag from actor **/
	let threshold_type = actor.getFlag( 'yugen-criticals', 'crit-threshold-type' );
	if ( !threshold_type || threshold_type === 'default' )
	{
		if ( ( game as any ).system?.id === 'lancer' )
		{
			if ( actor.type === 'mech' || actor.type === 'npc' )
			{
				threshold_type = 'total';
			}
			else
			{
				threshold_type = 'die';
			}
		}
		else
		{
			/** retrieve world critical threshold type setting **/
			threshold_type = ( game as any ).settings.get( 'yugen-criticals', 'critical-threshold-type' ) || 'die';
		}
	}

	/** retrieve threshold value from actor flag or world settings **/
	const threshold_value = actor.getFlag( 'yugen-criticals', 'crit-threshold-value' ) ?? ( game as any ).settings.get( 'yugen-criticals', 'critical-threshold-value' ) ?? 20;

	const has_d20 = roll.dice?.some( ( d : any ) =>
	{
		return d.faces === 20;
	} );

	debug_log( 'checking roll result:', {
		formula: roll.formula,
		total: roll.total,
		isCritical: roll.isCritical,
		isFumble: roll.isFumble,
		threshold_type,
		threshold_value,
		has_d20
	} );

	if ( has_d20 && threshold_type === 'total' )
	{
		if ( typeof roll.total === 'number' && roll.total >= threshold_value )
		{
			debug_log( 'critical hit detected via total threshold' );
			return 'critical';
		}
	}

	/**
	 * dnd5e v3/v4+ uses isCritical/isFumble properties.
	 * we check for strict boolean true to avoid threshold traps.
	 **/
	if ( roll.isCritical === true )
	{
		debug_log( 'natural critical hit detected via isCritical flag' );
		return 'critical';
	}

	if ( roll.isFumble === true )
	{
		debug_log( 'natural fumble detected via isFumble flag' );
		return 'fumble';
	}

	/**
	 * fallback: check dice results for natural 20/1
	 **/
	const d20 = roll.dice?.find( ( d : any ) =>
	{
		return d.faces === 20;
	} );
	if ( d20 )
	{
		/**
		 * skip check if it is a massive dice pool and we are ignoring them
		 **/
		if ( options.ignore_multi && d20.results.length > 2 )
		{
			debug_log( 'ignored d20 roll due to large dice pool (multi-dice ignore active)', d20.results );
			return null;
		}

		/**
		 * filter for active results if ignoring discarded dice
		 **/
		const valid_results = options.ignore_discarded
			? d20.results.filter( ( r : any ) =>
			{
				return r.active !== false && r.discarded !== true;
			} )
			: d20.results;

		debug_log( 'checking d20 results:', valid_results );

		if ( valid_results.some( ( r : any ) =>
		{
			return r.result === 20;
		} ) )
		{
			debug_log( 'natural critical hit detected via dice results (20)' );
			return 'critical';
		}

		if ( valid_results.some( ( r : any ) =>
		{
			return r.result === 1;
		} ) )
		{
			debug_log( 'natural fumble detected via dice results (1)' );
			return 'fumble';
		}
	}

	return null;
};
