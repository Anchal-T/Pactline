/**
 * Recovery option ranking and Pareto frontier calculation
 */

import type { RecoveryOption } from "./types.js";

export interface RankingCriteria {
  min_p_on_time: number;
  max_cost_delta_usd: number | null;
  prefer_current_vendor: boolean;
  require_all_constraints: boolean;
}

export interface RankedOption extends RecoveryOption {
  rank: number;
  pareto_optimal: boolean;
  eliminated_reason: string | null;
}

/**
 * Calculate Pareto frontier: options where no other option
 * is strictly better in both P(on-time) AND cost
 */
export function calculateParetoFrontier(
  options: readonly RecoveryOption[]
): Set<string> {
  const frontier = new Set<string>();
  
  for (const option of options) {
    let isDominated = false;
    
    // Check if any other option dominates this one
    for (const other of options) {
      if (other.option_id === option.option_id) continue;
      
      const otherCost = other.cost_delta_usd ?? 0;
      const optionCost = option.cost_delta_usd ?? 0;
      
      // Other dominates if: higher P(on-time) AND lower cost
      const higherProb = other.p_on_time > option.p_on_time;
      const lowerCost = otherCost < optionCost;
      const equalProb = Math.abs(other.p_on_time - option.p_on_time) < 0.01;
      const equalCost = Math.abs(otherCost - optionCost) < 100;
      
      if ((higherProb && (lowerCost || equalCost)) || 
          (equalProb && lowerCost)) {
        isDominated = true;
        break;
      }
    }
    
    if (!isDominated) {
      frontier.add(option.option_id);
    }
  }
  
  return frontier;
}

/**
 * Rank and filter recovery options
 */
export function rankOptions(
  options: readonly RecoveryOption[],
  criteria: RankingCriteria
): RankedOption[] {
  const frontier = calculateParetoFrontier(options);
  
  const ranked = options.map(option => {
    // Check elimination reasons
    let eliminatedReason: string | null = null;
    
    if (option.p_on_time < criteria.min_p_on_time) {
      eliminatedReason = `P(on-time) ${(option.p_on_time * 100).toFixed(1)}% below threshold ${(criteria.min_p_on_time * 100).toFixed(1)}%`;
    } else if (criteria.max_cost_delta_usd !== null && 
               option.cost_delta_usd !== null && 
               option.cost_delta_usd > criteria.max_cost_delta_usd) {
      eliminatedReason = `Cost $${option.cost_delta_usd.toLocaleString()} exceeds budget $${criteria.max_cost_delta_usd.toLocaleString()}`;
    } else if (criteria.require_all_constraints && option.constraints_failed.length > 0) {
      eliminatedReason = `Failed mandatory constraints: ${option.constraints_failed.join(", ")}`;
    } else if (option.constraints_failed.length > 0) {
      // Note failed constraints but don't eliminate
      eliminatedReason = null;
    }
    
    // Calculate composite score for ranking
    // Higher P(on-time) is better, lower cost is better
    const costNormalized = option.cost_delta_usd 
      ? Math.max(0, 1 - (option.cost_delta_usd / (criteria.max_cost_delta_usd ?? 100000)))
      : 1;
    const score = option.p_on_time * 0.7 + costNormalized * 0.3;
    
    return {
      ...option,
      rank: 0, // Will be assigned after sorting
      pareto_optimal: frontier.has(option.option_id),
      eliminated_reason: eliminatedReason,
    };
  });
  
  // Sort by score descending
  ranked.sort((a, b) => {
    // Non-eliminated options first
    if (a.eliminated_reason && !b.eliminated_reason) return 1;
    if (!a.eliminated_reason && b.eliminated_reason) return -1;
    
    // Then by Pareto optimality
    if (a.pareto_optimal && !b.pareto_optimal) return -1;
    if (!a.pareto_optimal && b.pareto_optimal) return 1;
    
    // Then by P(on-time)
    if (Math.abs(b.p_on_time - a.p_on_time) > 0.01) {
      return b.p_on_time - a.p_on_time;
    }
    
    // Finally by cost
    const aCost = a.cost_delta_usd ?? 0;
    const bCost = b.cost_delta_usd ?? 0;
    return aCost - bCost;
  });
  
  // Assign ranks
  ranked.forEach((option, index) => {
    option.rank = index + 1;
  });
  
  return ranked;
}

/**
 * Select recommended option
 */
export function selectRecommendation(
  ranked: RankedOption[]
): { option: RankedOption; reason: string } | null {
  // Find highest-ranked non-eliminated option
  const viable = ranked.filter(o => !o.eliminated_reason);
  
  if (viable.length === 0) {
    return null;
  }
  
  const best = viable[0]!;
  
  let reason = `Highest P(on-time) ${(best.p_on_time * 100).toFixed(1)}%`;
  
  if (best.pareto_optimal) {
    reason += `, on Pareto frontier`;
  }
  
  if (best.cost_delta_usd !== null) {
    reason += `, cost delta $${best.cost_delta_usd.toLocaleString()}`;
  }
  
  if (best.constraints_satisfied.length > 0) {
    reason += `, satisfies ${best.constraints_satisfied.length} constraints`;
  }
  
  return { option: best, reason };
}
