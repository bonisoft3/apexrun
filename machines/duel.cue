package apexmachines

import pronto "github.com/bonisoft3/pronto"

#Seats:  {type: "array", maxItems: 2, items: {type: "string", maxLength: 1, values: ["a", "b"]}}
#Winner: {type: "string", maxLength: 4, values: ["", "a", "b", "draw"]}

// Frames to a car's goal from the start, or -1 where it reached none.
#Goal: {type: "integer", min: -1, max: 1000000}

// A milestone as a racer's race lifted it (pronto's kinetic-machine record):
// its frame and kind, the checksum of that frame, every frame's two bytes
// since the milestone before it, and for the finish its result.
#Lifted: {
	frame:    {type: "integer", min: 0, max: 1000000}
	kind:     {type: "string", maxLength: 12, values: ["grid", "start", "checkpoint", "time-over", "duel-finish"]}
	checksum: {type: "string", maxLength: 24}
	inputs:   {type: "string", maxLength: 16384}
	winner:   #Winner
	goal_a:   #Goal
	goal_b:   #Goal
}
#Duel: {
	stage: #Stage
	seed:  #Seed
	seats: #Seats
	// Each side's session description, sent once its ICE gathering completes:
	// the challenger's offer and the target's answer.
	offer:    {type: "string", maxLength: 8192}
	answer: {type: "string", maxLength: 8192}
	// Each milestone joined under its frame and kind, with the seats that lifted it.
	lifts:  {type: "array", maxItems: 8, items: {type: "object", fields: {#Lifted..., by: #Seats}}}
	winner: #Winner
	goal_a: #Goal
	goal_b: #Goal
	// The frame and kind where the two racers' rows disagreed.
	dispute: {type: "string", maxLength: 24}
	// The seats a timeout found silent.
	silent: #Seats
}

// One duel: its two racers signal a data channel through it, race over the
// channel, and lift the race's milestones into it, which it joins and holds
// to each other; the finish both lifted alike is the result. A challenge link
// opens it in `waiting` with seat a taken until seat b joins. Each state's
// clock is its `after`: a racer silent past it is timed out.
duel: pronto.#Machine & {
	config: {
		id:      "apexrun_duel"
		initial: "waiting"
		states: {
			waiting: {
				on: {
					start:  {guard: "ready", target: "signalling"}
					cancel: {guard: "mayCancel", target: "abandoned"}
				}
				after: "600000": {target: "abandoned", actions: "timeout"}
			}
			signalling: {
				on: {
					cancel:   {guard: "mayCancel", target: "abandoned"}
					describe: {guard: ["undescribed", "offerStands"], actions: "describe"}
				}
				always: {guard: "connected", target: "racing"}
				after: "30000": {target: "abandoned", actions: "timeout"}
			}
			// Long enough for both racers' stages to load and a duel's whole
			// clock to run, 80 s from the grid. Once one racer has lifted the
			// finish, the other has fifteen seconds to lift theirs: `closing`'s
			// clock runs beside the race's, and the earlier ends it.
			racing: {
				initial: "open"
				on: {
					cancel: {guard: "mayCancel", target: "abandoned"}
					lift:   {guard: "unlifted", actions: "lift"}
				}
				after: "150000": {target: "abandoned", actions: "timeout"}
				states: {
					open: always: {guard: "finishLifted", target: "closing"}
					closing: after: "15000": {target: "#apexrun_duel.abandoned", actions: "timeout"}
				}
				always: [{guard: "desynced", target: "disputed"}, {guard: "settled", target: "finished", actions: "decide"}]
			}
			for phase in ["finished", "disputed", "abandoned"] {
				(phase): type: "final"
			}
		}
	}
	setup: {
		version: 1
		guards: {
			// Neither racer holds a seat in another duel still waiting, signalling or racing.
			ready: {
				rules:  ["allSeated"]
				sql:    "NOT EXISTS (SELECT FROM hybrid_apexrun_duel.member m JOIN hybrid_apexrun_duel.member o ON o.actor = m.actor AND o.instance_id <> m.instance_id JOIN hybrid_apexrun_duel.instance d ON d.id = o.instance_id WHERE m.instance_id = game.id AND d.state->>'phase' IN ('waiting', 'signalling', 'racing.open', 'racing.closing'))"
				reason: "racer_unavailable"
			}
			allSeated:   {reads: ["seats"], reason: "waiting_for_players"}
			mayCancel:   {reads: ["_origin"], reason: "not_inviter"}
			undescribed: {reads: ["_origin"], reason: "described"}
			offerStands: {reads: ["_origin"], reason: "no_offer"}
			unlifted:    {reads: ["_origin", "frame", "kind"], reason: "lifted"}
			for g in ["connected", "desynced", "settled", "finishLifted"] {(g): reads: []}
		}
		actions: {
			describe: {reads: ["_origin", "description"], writes: ["offer", "answer"]}
			lift:     {reads: ["_origin", "frame", "kind", "checksum", "inputs", "winner", "goal_a", "goal_b"], writes: ["lifts", "dispute"]}
			decide:   {reads: [], writes: ["winner", "goal_a", "goal_b"]}
			timeout:  {reads: [], writes: ["silent"]}
		}
		types: {
			context: {type: "object", fields: #Duel}
			// A racer's duel: the peer's description, whether its own is in,
			// the milestones lifted so far by whom, and how it ended.
			view: {type: "object", fields: {
				stage:     #Stage
				seed:      #Seed
				peer:      {type: "string", maxLength: 8192}
				described: {type: "boolean"}
				lifted:    {type: "array", maxItems: 8, items: {type: "object", fields: {frame: #Lifted.frame, kind: #Lifted.kind, by: #Seats}}}
				winner:    #Winner
				goal_a:    #Goal
				goal_b:    #Goal
				dispute:   {type: "string", maxLength: 24}
				silent:    #Seats
				phase:     {type: "string", maxLength: 14, values: ["waiting", "signalling", "racing.open", "racing.closing", "finished", "disputed", "abandoned"]}
			}}
			events: {
				start:    {tier: "mecha", payload: {type: "object", fields: seats: #Seats}}
				cancel:   {tier: "omnishell", payload: {type: "object", fields: {}}}
				describe: {tier: "omnishell", payload: {type: "object", fields: description: {type: "string", maxLength: 8192}}}
				lift:     {tier: "omnishell", payload: {type: "object", fields: #Lifted}}
			}
		}
	}
}
