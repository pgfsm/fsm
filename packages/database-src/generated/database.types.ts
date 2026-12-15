export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  fsm_core: {
    Tables: {
      api_keys: {
        Row: {
          created_at: string;
          id: string;
          key_hash: string;
          last_used_at: string | null;
          name: string;
          prefix: string;
          revoked_at: string | null;
          role: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          key_hash: string;
          last_used_at?: string | null;
          name: string;
          prefix: string;
          revoked_at?: string | null;
          role: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          key_hash?: string;
          last_used_at?: string | null;
          name?: string;
          prefix?: string;
          revoked_at?: string | null;
          role?: string;
        };
        Relationships: [];
      };
      async_operation_instance_and_async_operation_workerlet: {
        Row: {
          async_operation_instance_and_async_operation_workerlet_id: string;
          async_operation_instance_id: string;
          async_operation_language: string;
          async_operation_name: string;
          async_operation_type: string;
          async_operation_version: string;
          async_operation_workerlet_id: string | null;
          created_at: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
          scheduled_at: string | null;
          status: string;
        };
        Insert: {
          async_operation_instance_and_async_operation_workerlet_id?: string;
          async_operation_instance_id: string;
          async_operation_language: string;
          async_operation_name: string;
          async_operation_type: string;
          async_operation_version: string;
          async_operation_workerlet_id?: string | null;
          created_at?: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
          scheduled_at?: string | null;
          status?: string;
        };
        Update: {
          async_operation_instance_and_async_operation_workerlet_id?: string;
          async_operation_instance_id?: string;
          async_operation_language?: string;
          async_operation_name?: string;
          async_operation_type?: string;
          async_operation_version?: string;
          async_operation_workerlet_id?: string | null;
          created_at?: string;
          parent_fsm_name?: string;
          parent_fsm_version?: string;
          scheduled_at?: string | null;
          status?: string;
        };
        Relationships: [];
      };
      async_operation_meta: {
        Row: {
          async_operation_language: string;
          async_operation_meta_id: string;
          async_operation_name: string;
          async_operation_type: string;
          async_operation_version: string;
          max_concurrency: number;
          parent_fsm_name: string;
          parent_fsm_version: string;
          updated_at: string;
          updated_by_pid: string;
        };
        Insert: {
          async_operation_language: string;
          async_operation_meta_id?: string;
          async_operation_name: string;
          async_operation_type: string;
          async_operation_version: string;
          max_concurrency?: number;
          parent_fsm_name: string;
          parent_fsm_version: string;
          updated_at?: string;
          updated_by_pid: string;
        };
        Update: {
          async_operation_language?: string;
          async_operation_meta_id?: string;
          async_operation_name?: string;
          async_operation_type?: string;
          async_operation_version?: string;
          max_concurrency?: number;
          parent_fsm_name?: string;
          parent_fsm_version?: string;
          updated_at?: string;
          updated_by_pid?: string;
        };
        Relationships: [];
      };
      async_operation_workerlet: {
        Row: {
          active_pid_number: number;
          async_operation_workerlet_id: string;
          async_operation_workerlet_pid: string;
          last_heartbeat: string;
          max_pid_number: number;
          registered_at: string;
          supported_async_operations: Json;
        };
        Insert: {
          active_pid_number?: number;
          async_operation_workerlet_id?: string;
          async_operation_workerlet_pid: string;
          last_heartbeat?: string;
          max_pid_number: number;
          registered_at?: string;
          supported_async_operations?: Json;
        };
        Update: {
          active_pid_number?: number;
          async_operation_workerlet_id?: string;
          async_operation_workerlet_pid?: string;
          last_heartbeat?: string;
          max_pid_number?: number;
          registered_at?: string;
          supported_async_operations?: Json;
        };
        Relationships: [];
      };
      fsm_async_operation_queue_event_logs: {
        Row: {
          async_operation_fn_name: string | null;
          async_operation_queue_event_log_id: string;
          async_operation_queue_msg_id: number | null;
          async_operation_queue_name: string | null;
          async_operation_queue_type: string | null;
          async_operation_queue_version: string | null;
          error_message: string | null;
          event_data: Json | null;
          event_delay: number | null;
          event_name: string | null;
          event_output: Json | null;
          event_status: string | null;
          execution_duration: number | null;
          execution_finished_at: string | null;
          execution_started_at: string | null;
          send_to_parent_queue_id: string | null;
          send_to_parent_queue_id_event_name: string | null;
        };
        Insert: {
          async_operation_fn_name?: string | null;
          async_operation_queue_event_log_id?: string;
          async_operation_queue_msg_id?: number | null;
          async_operation_queue_name?: string | null;
          async_operation_queue_type?: string | null;
          async_operation_queue_version?: string | null;
          error_message?: string | null;
          event_data?: Json | null;
          event_delay?: number | null;
          event_name?: string | null;
          event_output?: Json | null;
          event_status?: string | null;
          execution_duration?: number | null;
          execution_finished_at?: string | null;
          execution_started_at?: string | null;
          send_to_parent_queue_id?: string | null;
          send_to_parent_queue_id_event_name?: string | null;
        };
        Update: {
          async_operation_fn_name?: string | null;
          async_operation_queue_event_log_id?: string;
          async_operation_queue_msg_id?: number | null;
          async_operation_queue_name?: string | null;
          async_operation_queue_type?: string | null;
          async_operation_queue_version?: string | null;
          error_message?: string | null;
          event_data?: Json | null;
          event_delay?: number | null;
          event_name?: string | null;
          event_output?: Json | null;
          event_status?: string | null;
          execution_duration?: number | null;
          execution_finished_at?: string | null;
          execution_started_at?: string | null;
          send_to_parent_queue_id?: string | null;
          send_to_parent_queue_id_event_name?: string | null;
        };
        Relationships: [];
      };
      fsm_dependencies: {
        Row: {
          child_fsm_name: string;
          child_fsm_version: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
        };
        Insert: {
          child_fsm_name: string;
          child_fsm_version: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
        };
        Update: {
          child_fsm_name?: string;
          child_fsm_version?: string;
          parent_fsm_name?: string;
          parent_fsm_version?: string;
        };
        Relationships: [];
      };
      fsm_instance: {
        Row: {
          childrens: Json | null;
          ended_at: string | null;
          fsm_instance_context: Json | null;
          fsm_instance_error: Json | null;
          fsm_instance_output: Json | null;
          fsm_instance_state: Json | null;
          fsm_instance_status: Json | null;
          fsm_instance_xstate_state: Json | null;
          fsm_name: string | null;
          fsm_type: string | null;
          fsm_version: string | null;
          id: string;
          internal_event_count: number;
          internal_event_queue: Json;
          parent_fsm_instance_id: string | null;
          parent_invoke_id: string | null;
          started_at: string | null;
          total_async_operation_queue_data: Json | null;
          total_schedule_queue_data: Json | null;
          worker_lock_expires_at: string | null;
          worker_locked: boolean | null;
          worker_locked_at: string | null;
          worker_locked_by: string | null;
        };
        Insert: {
          childrens?: Json | null;
          ended_at?: string | null;
          fsm_instance_context?: Json | null;
          fsm_instance_error?: Json | null;
          fsm_instance_output?: Json | null;
          fsm_instance_state?: Json | null;
          fsm_instance_status?: Json | null;
          fsm_instance_xstate_state?: Json | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          id?: string;
          internal_event_count?: number;
          internal_event_queue?: Json;
          parent_fsm_instance_id?: string | null;
          parent_invoke_id?: string | null;
          started_at?: string | null;
          total_async_operation_queue_data?: Json | null;
          total_schedule_queue_data?: Json | null;
          worker_lock_expires_at?: string | null;
          worker_locked?: boolean | null;
          worker_locked_at?: string | null;
          worker_locked_by?: string | null;
        };
        Update: {
          childrens?: Json | null;
          ended_at?: string | null;
          fsm_instance_context?: Json | null;
          fsm_instance_error?: Json | null;
          fsm_instance_output?: Json | null;
          fsm_instance_state?: Json | null;
          fsm_instance_status?: Json | null;
          fsm_instance_xstate_state?: Json | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          id?: string;
          internal_event_count?: number;
          internal_event_queue?: Json;
          parent_fsm_instance_id?: string | null;
          parent_invoke_id?: string | null;
          started_at?: string | null;
          total_async_operation_queue_data?: Json | null;
          total_schedule_queue_data?: Json | null;
          worker_lock_expires_at?: string | null;
          worker_locked?: boolean | null;
          worker_locked_at?: string | null;
          worker_locked_by?: string | null;
        };
        Relationships: [];
      };
      fsm_instance_and_fsm_workerlet: {
        Row: {
          created_at: string;
          dispatch_type: string;
          fsm_instance_and_fsm_workerlet_id: string;
          fsm_instance_id: string;
          fsm_name: string;
          fsm_version: string;
          fsm_workerlet_id: string | null;
          scheduled_at: string | null;
          status: string;
        };
        Insert: {
          created_at?: string;
          dispatch_type?: string;
          fsm_instance_and_fsm_workerlet_id?: string;
          fsm_instance_id: string;
          fsm_name: string;
          fsm_version: string;
          fsm_workerlet_id?: string | null;
          scheduled_at?: string | null;
          status?: string;
        };
        Update: {
          created_at?: string;
          dispatch_type?: string;
          fsm_instance_and_fsm_workerlet_id?: string;
          fsm_instance_id?: string;
          fsm_name?: string;
          fsm_version?: string;
          fsm_workerlet_id?: string | null;
          scheduled_at?: string | null;
          status?: string;
        };
        Relationships: [];
      };
      fsm_instance_lock: {
        Row: {
          expires_at: string | null;
          fsm_instance_id: string;
          locked: boolean | null;
          locked_at: string | null;
          locked_by: string | null;
        };
        Insert: {
          expires_at?: string | null;
          fsm_instance_id: string;
          locked?: boolean | null;
          locked_at?: string | null;
          locked_by?: string | null;
        };
        Update: {
          expires_at?: string | null;
          fsm_instance_id?: string;
          locked?: boolean | null;
          locked_at?: string | null;
          locked_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "fsm_instance_lock_fsm_instance_id_fkey";
            columns: ["fsm_instance_id"];
            isOneToOne: true;
            referencedRelation: "fsm_instance";
            referencedColumns: ["id"];
          },
        ];
      };
      fsm_instance_queue_event_logs: {
        Row: {
          error_message: string | null;
          event_data: Json | null;
          event_delay: number | null;
          event_name: string | null;
          event_output: Json | null;
          event_source: string;
          event_status: string | null;
          execution_duration: number | null;
          execution_finished_at: string | null;
          execution_started_at: string | null;
          fsm_instance_id: string | null;
          fsm_instance_id_fsm_type: string | null;
          fsm_instance_id_fsm_version: string | null;
          fsm_instance_queue_event_log_id: string;
          fsm_instance_queue_msg_id: number | null;
        };
        Insert: {
          error_message?: string | null;
          event_data?: Json | null;
          event_delay?: number | null;
          event_name?: string | null;
          event_output?: Json | null;
          event_source?: string;
          event_status?: string | null;
          execution_duration?: number | null;
          execution_finished_at?: string | null;
          execution_started_at?: string | null;
          fsm_instance_id?: string | null;
          fsm_instance_id_fsm_type?: string | null;
          fsm_instance_id_fsm_version?: string | null;
          fsm_instance_queue_event_log_id?: string;
          fsm_instance_queue_msg_id?: number | null;
        };
        Update: {
          error_message?: string | null;
          event_data?: Json | null;
          event_delay?: number | null;
          event_name?: string | null;
          event_output?: Json | null;
          event_source?: string;
          event_status?: string | null;
          execution_duration?: number | null;
          execution_finished_at?: string | null;
          execution_started_at?: string | null;
          fsm_instance_id?: string | null;
          fsm_instance_id_fsm_type?: string | null;
          fsm_instance_id_fsm_version?: string | null;
          fsm_instance_queue_event_log_id?: string;
          fsm_instance_queue_msg_id?: number | null;
        };
        Relationships: [
          {
            foreignKeyName:
              "fsm_instance_queue_event_logs_fsm_instance_id_fkey";
            columns: ["fsm_instance_id"];
            isOneToOne: false;
            referencedRelation: "fsm_instance";
            referencedColumns: ["id"];
          },
        ];
      };
      fsm_instance_transitions_auth: {
        Row: {
          fsm_instance_event_type: string | null;
          fsm_instance_id: string | null;
          fsm_name: string | null;
          fsm_type: string | null;
          fsm_version: string | null;
          groups: Json[] | null;
          id: string;
          meta_info: Json | null;
          module_tag: Json | null;
          users: Json[] | null;
        };
        Insert: {
          fsm_instance_event_type?: string | null;
          fsm_instance_id?: string | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          groups?: Json[] | null;
          id?: string;
          meta_info?: Json | null;
          module_tag?: Json | null;
          users?: Json[] | null;
        };
        Update: {
          fsm_instance_event_type?: string | null;
          fsm_instance_id?: string | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          groups?: Json[] | null;
          id?: string;
          meta_info?: Json | null;
          module_tag?: Json | null;
          users?: Json[] | null;
        };
        Relationships: [
          {
            foreignKeyName:
              "fsm_instance_transitions_auth_fsm_instance_id_fkey";
            columns: ["fsm_instance_id"];
            isOneToOne: false;
            referencedRelation: "fsm_instance";
            referencedColumns: ["id"];
          },
        ];
      };
      fsm_json: {
        Row: {
          fsm_json: Json | null;
          fsm_name: string | null;
          fsm_type: string | null;
          fsm_version: string | null;
          id: number;
        };
        Insert: {
          fsm_json?: Json | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          id?: number;
        };
        Update: {
          fsm_json?: Json | null;
          fsm_name?: string | null;
          fsm_type?: string | null;
          fsm_version?: string | null;
          id?: number;
        };
        Relationships: [];
      };
      fsm_states: {
        Row: {
          computed_state_id_ltree: unknown;
          computed_state_key_ltree: unknown;
          context: Json | null;
          data: Json | null;
          description: string | null;
          entry: Json | null;
          exit: Json | null;
          fsm_name: string | null;
          fsm_on: Json | null;
          fsm_order: number | null;
          fsm_version: string | null;
          history: string | null;
          id: string;
          initial: Json | null;
          invoke: Json | null;
          key: string;
          output: Json | null;
          output_name: string | null;
          parent_node: string | null;
          state_id_with_fsm_name_and_fsm_version: string;
          states: Json | null;
          transitions: Json | null;
          type: Database["fsm_core"]["Enums"]["fsm_state_type"];
        };
        Insert: {
          computed_state_id_ltree: unknown;
          computed_state_key_ltree: unknown;
          context?: Json | null;
          data?: Json | null;
          description?: string | null;
          entry?: Json | null;
          exit?: Json | null;
          fsm_name?: string | null;
          fsm_on?: Json | null;
          fsm_order?: number | null;
          fsm_version?: string | null;
          history?: string | null;
          id: string;
          initial?: Json | null;
          invoke?: Json | null;
          key: string;
          output?: Json | null;
          output_name?: string | null;
          parent_node?: string | null;
          state_id_with_fsm_name_and_fsm_version: string;
          states?: Json | null;
          transitions?: Json | null;
          type: Database["fsm_core"]["Enums"]["fsm_state_type"];
        };
        Update: {
          computed_state_id_ltree?: unknown;
          computed_state_key_ltree?: unknown;
          context?: Json | null;
          data?: Json | null;
          description?: string | null;
          entry?: Json | null;
          exit?: Json | null;
          fsm_name?: string | null;
          fsm_on?: Json | null;
          fsm_order?: number | null;
          fsm_version?: string | null;
          history?: string | null;
          id?: string;
          initial?: Json | null;
          invoke?: Json | null;
          key?: string;
          output?: Json | null;
          output_name?: string | null;
          parent_node?: string | null;
          state_id_with_fsm_name_and_fsm_version?: string;
          states?: Json | null;
          transitions?: Json | null;
          type?: Database["fsm_core"]["Enums"]["fsm_state_type"];
        };
        Relationships: [];
      };
      fsm_transitions: {
        Row: {
          actions: Json | null;
          computed_sanitized_source_ltree: unknown;
          computed_sanitized_target_ltree_array: unknown[] | null;
          computed_transition_domain_lca: string | null;
          cond: Json | null;
          event_type: string;
          fsm_name: string | null;
          fsm_version: string | null;
          id: number;
          reenter: boolean | null;
          source: string;
          target: string[] | null;
        };
        Insert: {
          actions?: Json | null;
          computed_sanitized_source_ltree: unknown;
          computed_sanitized_target_ltree_array?: unknown[] | null;
          computed_transition_domain_lca?: string | null;
          cond?: Json | null;
          event_type: string;
          fsm_name?: string | null;
          fsm_version?: string | null;
          id?: number;
          reenter?: boolean | null;
          source: string;
          target?: string[] | null;
        };
        Update: {
          actions?: Json | null;
          computed_sanitized_source_ltree?: unknown;
          computed_sanitized_target_ltree_array?: unknown[] | null;
          computed_transition_domain_lca?: string | null;
          cond?: Json | null;
          event_type?: string;
          fsm_name?: string | null;
          fsm_version?: string | null;
          id?: number;
          reenter?: boolean | null;
          source?: string;
          target?: string[] | null;
        };
        Relationships: [];
      };
      fsm_workerlet: {
        Row: {
          active_workers: number;
          fsm_modules: Json;
          fsm_workerlet_id: string;
          fsm_workerlet_pid: string;
          last_heartbeat: string;
          max_concurrency: number;
          registered_at: string;
        };
        Insert: {
          active_workers?: number;
          fsm_modules?: Json;
          fsm_workerlet_id?: string;
          fsm_workerlet_pid: string;
          last_heartbeat?: string;
          max_concurrency: number;
          registered_at?: string;
        };
        Update: {
          active_workers?: number;
          fsm_modules?: Json;
          fsm_workerlet_id?: string;
          fsm_workerlet_pid?: string;
          last_heartbeat?: string;
          max_concurrency?: number;
          registered_at?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      api_system_event_name: { Args: never; Returns: string };
      api_system_queue_type: { Args: never; Returns: string };
      api_system_queue_uuid: { Args: never; Returns: string };
      archive_event_from_fsm_type_worker_v2: {
        Args: {
          fsm_instance_data_save_fsm_context: Json;
          fsm_instance_data_save_fsm_error?: Json;
          fsm_instance_data_save_fsm_output?: Json;
          fsm_instance_data_save_fsm_state: Json;
          fsm_instance_data_save_fsm_status: Json;
          fsm_instance_data_save_fsm_xstate_state: Json;
          input_total_async_operation_queue_data: Json;
          input_total_schedule_queue_data: Json;
          processed_internal_event?: Json;
          raised_events?: Json;
          remove_current_queue_msg_id: number;
          remove_from_current_fsm_instance_queue_id: string;
          to_be_added_async_operation_queue_data: Json;
          to_be_added_schedule_queue_data: Json;
          to_be_removed_async_operation_queue_msg_ids: Json;
          to_be_removed_schedule_queue_msg_ids: Json;
        };
        Returns: Json;
      };
      archive_fsm_instance_queue_messages_v2: {
        Args: { input_fsm_instance_id: string };
        Returns: number[];
      };
      async_operation_messages_not_queued_v2: {
        Args: { input_messages: Json };
        Returns: Json;
      };
      async_operation_schedule_next_pending: {
        Args: { input_stale_threshold_seconds?: number };
        Returns: boolean;
      };
      build_nested_json_recursive: { Args: { paths: string[] }; Returns: Json };
      check_registry_and_working_for_async_actors_for_fsm_instance_an: {
        Args: {
          input_async_actors: Json;
          input_fsm_name: string;
          input_fsm_version: string;
        };
        Returns: Json;
      };
      check_registry_for_async_actors: {
        Args: {
          input_async_actors: Json;
          input_fsm_name: string;
          input_fsm_version: string;
        };
        Returns: Json;
      };
      claim_pending_async_operation_events_for_workers_v2: {
        Args: { input_workers: Json };
        Returns: Json[];
      };
      claim_pending_async_operation_events_with_capacity_v2: {
        Args: { input_workers: Json };
        Returns: Json[];
      };
      claim_scheduled_for_async_operation_workerlet: {
        Args: { input_workerlet_id: string };
        Returns: Json;
      };
      claim_scheduled_for_fsmlet: {
        Args: { input_fsmlet_id: string };
        Returns: Json;
      };
      compute_async_operation_queue_name_v2: {
        Args: {
          input_async_operation_language: string;
          input_async_operation_name: string;
          input_async_operation_type: string;
          input_async_operation_version: string;
          input_parent_fsm_name: string;
          input_parent_fsm_version: string;
        };
        Returns: string;
      };
      compute_child_exit_set_v1: {
        Args: { state_node_set: unknown[]; transition_domain_lca: unknown };
        Returns: string[];
      };
      compute_entry_actions_v1: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          is_initial_transition: boolean;
          transition_record:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
        };
        Returns: Json;
      };
      compute_entry_set_v2: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          is_initial_transition: boolean;
          transition_records:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: Json;
      };
      compute_exit_actions_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_node_set: string[];
          transition_record:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
        };
        Returns: Json;
      };
      compute_full_exit_set_v1: {
        Args: {
          state_node_set: string[];
          transition_record:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
        };
        Returns: string[];
      };
      compute_full_exit_set_v2: {
        Args: {
          state_node_set: string[];
          transition_record:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
        };
        Returns: string[];
      };
      create_api_key: {
        Args: { input_name: string; input_role: string };
        Returns: Json;
      };
      create_async_operation_instance_and_notify_async_operation_sche: {
        Args: {
          input_async_operation_instance_id: string;
          input_async_operation_language: string;
          input_async_operation_name: string;
          input_async_operation_type: string;
          input_async_operation_version: string;
          input_parent_fsm_name: string;
          input_parent_fsm_version: string;
        };
        Returns: undefined;
      };
      create_fsm_instance_from_name_v2: {
        Args: {
          create_pgmq_queue?: boolean;
          input_fsm_context: Json;
          input_fsm_name: string;
          input_fsm_version: string;
          input_parent_fsm_instance_id?: string;
          input_parent_invoke_id?: string;
        };
        Returns: Json;
      };
      deregister_fsmlet: { Args: { input_fsmlet_id: string }; Returns: number };
      discard_fsm_macrostep_v2: {
        Args: {
          input_instance_row:
            Database["fsm_core"]["Tables"]["fsm_instance"]["Row"];
          input_processed_internal_event: Json;
          input_processed_message?: Json;
          input_processed_queue_msg_id: number;
          input_reason: string;
        };
        Returns: Json;
      };
      enqueue_fsm_dispatch_v1: {
        Args: {
          input_dispatch_type?: string;
          input_fsm_name: string;
          input_fsm_version: string;
          input_instance_id: string;
        };
        Returns: undefined;
      };
      enqueue_fsm_dispatch_v2: {
        Args: {
          input_dispatch_type?: string;
          input_fsm_name: string;
          input_fsm_version: string;
          input_instance_id: string;
        };
        Returns: undefined;
      };
      ensure_async_operation_queue_for_worker_v2: {
        Args: {
          input_async_operation_language: string;
          input_async_operation_name: string;
          input_async_operation_type: string;
          input_async_operation_version: string;
          input_parent_fsm_name: string;
          input_parent_fsm_version: string;
        };
        Returns: Json;
      };
      enter_states_v2: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          is_initial: boolean;
          state_node_set: string[];
          transition_records:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: Json;
      };
      exit_states_v2: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          state_node_set: string[];
          transition_records:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: Json;
      };
      find_least_common_ancestor_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_paths: unknown[];
        };
        Returns: unknown;
      };
      finish_async_operation_event_v2: {
        Args: {
          input_archive_reason: string;
          input_async_operation_queue_msg_id: number;
          input_async_operation_queue_name: string;
          input_async_operation_queue_type?: string;
          input_async_operation_queue_version?: string;
          input_error_message?: string;
          input_event_action_type?: string;
          input_event_data?: Json;
          input_event_delay?: number;
          input_event_name?: string;
          input_event_output?: Json;
          input_event_status?: string;
          input_execution_duration?: number;
          input_execution_finished_at?: string;
          input_execution_started_at?: string;
          input_send_to_parent_queue_id?: string;
          input_send_to_parent_queue_id_event_name?: string;
        };
        Returns: Json;
      };
      fsm_get_all_state_nodes_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_paths: string[];
        };
        Returns: string[];
      };
      fsm_get_all_state_nodes_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_paths: string[];
        };
        Returns: string[];
      };
      fsm_get_initial_state_nodes_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_path: unknown;
        };
        Returns: string[];
      };
      fsm_get_initial_state_nodes_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_path: unknown;
        };
        Returns: string[];
      };
      fsm_get_initial_state_nodes_with_ancestors_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_path: unknown;
        };
        Returns: string[];
      };
      fsm_get_initial_state_nodes_with_ancestors_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_path: unknown;
        };
        Returns: string[];
      };
      fsm_json_schema: { Args: never; Returns: Json };
      fsm_worker_v1: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          p_state_value: Json;
        };
        Returns: Json;
      };
      fsm_worker_v2: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_value: Json;
        };
        Returns: Json;
      };
      get_ancestor_states_for_entry_v1: {
        Args: {
          ancestors: string[];
          fsm_name_param: string;
          fsm_version_param: string;
          reentrancy_domain: string;
        };
        Returns:
          Database["fsm_core"]["CompositeTypes"]["ancestor_states_result_v1"];
        SetofOptions: {
          from: "*";
          to: "ancestor_states_result_v1";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      get_ancestor_states_for_entry_v2: {
        Args: {
          ancestors: string[];
          fsm_name_param: string;
          fsm_version_param: string;
          reentrancy_domain: string;
        };
        Returns:
          Database["fsm_core"]["CompositeTypes"]["ancestor_states_result_v2"];
        SetofOptions: {
          from: "*";
          to: "ancestor_states_result_v2";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      get_descendant_states_for_entry_v1: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_id: string;
        };
        Returns:
          Database["fsm_core"]["CompositeTypes"]["descendant_states_result_v1"];
        SetofOptions: {
          from: "*";
          to: "descendant_states_result_v1";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      get_descendant_states_for_entry_v2: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_id: string;
        };
        Returns:
          Database["fsm_core"]["CompositeTypes"]["descendant_states_result_v2"];
        SetofOptions: {
          from: "*";
          to: "descendant_states_result_v2";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      get_entry_actions_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_paths: string[];
        };
        Returns: Json;
      };
      get_entry_actions_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_paths: string[];
        };
        Returns: Json;
      };
      get_exit_actions_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_paths: string[];
        };
        Returns: Json;
      };
      get_exit_actions_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_paths: string[];
        };
        Returns: Json;
      };
      get_fsm_data_resolve_state_value_v2: {
        Args: { input_fsm_id: string };
        Returns: Json;
      };
      get_initial_actions_v1: {
        Args: {
          p_fsm_name: string;
          p_fsm_version: string;
          p_state_paths: string[];
        };
        Returns: Json;
      };
      get_initial_actions_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_state_paths: string[];
        };
        Returns: Json;
      };
      get_proper_ancestors: {
        Args: { state_path_ltree: string; to_state_path_ltree: string };
        Returns: string[];
      };
      get_proper_ancestors_ltree: {
        Args: { state_path_ltree: unknown; to_state_path_ltree: unknown };
        Returns: unknown[];
      };
      get_transition_domain_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_reenter: boolean;
          input_source: unknown;
          input_targets: unknown[];
        };
        Returns: unknown;
      };
      guard_passes_v2: { Args: { cond: Json }; Returns: boolean };
      hello: { Args: { input_text: string }; Returns: undefined };
      hello_niraj: { Args: { input_text: string }; Returns: undefined };
      insert_fsm_dependencies: {
        Args: {
          p_dependent_children: Json;
          p_parent_name: string;
          p_parent_version: string;
        };
        Returns: undefined;
      };
      is_descendant: {
        Args: { input_child: unknown; input_parent: unknown };
        Returns: boolean;
      };
      is_in_final_state_v2: {
        Args: {
          fsm_name_param: string;
          fsm_version_param: string;
          state_node_set: string[];
          state_path: string;
        };
        Returns: boolean;
      };
      json_matches_schema: {
        Args: { instance: Json; schema: Json };
        Returns: boolean;
      };
      jsonb_all_paths: {
        Args: { j: Json; prefix?: string };
        Returns: string[];
      };
      jsonb_deep_merge: { Args: { a: Json; b: Json }; Returns: Json };
      jsonb_matches_schema: {
        Args: { instance: Json; schema: Json };
        Returns: boolean;
      };
      jsonschema_is_valid: { Args: { schema: Json }; Returns: boolean };
      jsonschema_validation_errors: {
        Args: { instance: Json; schema: Json };
        Returns: string[];
      };
      list_api_keys: {
        Args: never;
        Returns: {
          created_at: string;
          id: string;
          last_used_at: string;
          name: string;
          prefix: string;
          revoked_at: string;
          role: string;
        }[];
      };
      load_async_operation_meta_v2: {
        Args: {
          input_async_operation_language: string;
          input_async_operation_name: string;
          input_async_operation_type: string;
          input_async_operation_version: string;
          input_parent_fsm_name: string;
          input_parent_fsm_version: string;
          input_updated_by_pid: string;
        };
        Returns: Json;
      };
      load_fsm_from_json_v2: {
        Args: {
          input_dependent_children?: Json;
          input_fsm_name: string;
          input_fsm_version: string;
          json_input: Json;
          root_node_text: string;
        };
        Returns: Json;
      };
      load_fsm_state_from_json_v1: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          json_input: Json;
          root_node_text: string;
        };
        Returns: Json;
      };
      load_fsm_state_from_json_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          json_input: Json;
          root_node_text: string;
        };
        Returns: Json;
      };
      load_fsm_transition_from_json_v1: {
        Args: {
          fsm_name: string;
          fsm_version: string;
          json_input: Json;
          root_node_text: string;
        };
        Returns: Json;
      };
      load_fsm_transition_from_json_v2: {
        Args: {
          fsm_name: string;
          fsm_version: string;
          json_input: Json;
          root_node_text: string;
        };
        Returns: Json;
      };
      lock_fsm_instance: {
        Args: { input_fsm_instance_id: string; input_locked_by: string };
        Returns: boolean;
      };
      log_async_operation_cancel_ack_v2: {
        Args: {
          input_async_operation_queue_msg_id: number;
          input_async_operation_queue_name: string;
          input_cancel_to_ack_ms: number;
          input_invoke_id: string;
          input_outcome: string;
          input_reason: string;
        };
        Returns: string;
      };
      macrostep_v1: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          p_state_value: string[];
        };
        Returns: Json;
      };
      macrostep_v2: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_value: string[];
        };
        Returns: Json;
      };
      microstep_v1: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          state_value_node_set: string[];
          transition_record:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
        };
        Returns: Json;
      };
      microstep_v2:
        | {
          Args: {
            event_name: string;
            fsm_name_param: string;
            fsm_version_param: string;
            state_value_node_set: string[];
            transition_record:
              Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"];
          };
          Returns: Json;
        }
        | {
          Args: {
            event_name: string;
            fsm_name_param: string;
            fsm_version_param: string;
            state_value_node_set: string[];
            transition_records:
              Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
          };
          Returns: Json;
        };
      path_string_to_jsonb: { Args: { path: string }; Returns: Json };
      pg_advisory_unlock:
        | { Args: { key: number }; Returns: boolean }
        | { Args: { key1: number; key2: number }; Returns: boolean };
      pg_system_event_name: { Args: never; Returns: string };
      pg_system_queue_type: { Args: never; Returns: string };
      pg_system_queue_uuid: { Args: never; Returns: string };
      pg_try_advisory_lock:
        | { Args: { key: number }; Returns: boolean }
        | { Args: { key1: number; key2: number }; Returns: boolean };
      register_scheduler_job_v2: {
        Args: { input_schedule?: string };
        Returns: Json;
      };
      remove_conflicting_transitions_v2: {
        Args: {
          state_node_set: string[];
          transition_records:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
      };
      remove_hashtag_from_text: {
        Args: { input_text: string };
        Returns: string;
      };
      require_version: { Args: { input_expected: string }; Returns: undefined };
      resolve_state_value_v1: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_json: Json;
        };
        Returns: Json;
      };
      resolve_state_value_v2: {
        Args: {
          input_fsm_name: string;
          input_fsm_version: string;
          input_json: Json;
        };
        Returns: Json;
      };
      resume_event_for_fsm_worker_v2: {
        Args: { input_fsm_instance_id: string };
        Returns: Json;
      };
      revoke_api_key: { Args: { input_id_or_name: string }; Returns: boolean };
      sanitize_text_array_to_ltree_array: {
        Args: { input_array: string[] };
        Returns: unknown[];
      };
      sanitize_text_array_to_ltree_text_array: {
        Args: { input_array: string[] };
        Returns: string[];
      };
      sanitize_text_to_ltree: {
        Args: { input_text: string };
        Returns: unknown;
      };
      schedule_all_pending: {
        Args: { input_stale_threshold_seconds?: number };
        Returns: undefined;
      };
      schedule_next_pending: {
        Args: { input_stale_threshold_seconds?: number };
        Returns: boolean;
      };
      scheduler_job_status_v2: { Args: never; Returns: Json };
      select_all_transitions_v1: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          p_state_value: string[];
        };
        Returns: Json;
      };
      select_all_transitions_v2: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_value: string[];
        };
        Returns: Json;
      };
      select_transitions_from_node_v2: {
        Args: {
          candidates:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
          node: string;
          nodes: string[];
        };
        Returns: Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
      };
      select_transitions_v2: {
        Args: {
          active_nodes: string[];
          candidates:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
      };
      select_transitions_with_guard_eval_v1: {
        Args: {
          input_all_transitions:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: {
          actions: Json | null;
          computed_sanitized_source_ltree: unknown;
          computed_sanitized_target_ltree_array: unknown[] | null;
          computed_transition_domain_lca: string | null;
          cond: Json | null;
          event_type: string;
          fsm_name: string | null;
          fsm_version: string | null;
          id: number;
          reenter: boolean | null;
          source: string;
          target: string[] | null;
        }[];
        SetofOptions: {
          from: "*";
          to: "fsm_transitions";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      select_transitions_with_guard_eval_v2: {
        Args: {
          input_all_transitions:
            Database["fsm_core"]["Tables"]["fsm_transitions"]["Row"][];
        };
        Returns: {
          actions: Json | null;
          computed_sanitized_source_ltree: unknown;
          computed_sanitized_target_ltree_array: unknown[] | null;
          computed_transition_domain_lca: string | null;
          cond: Json | null;
          event_type: string;
          fsm_name: string | null;
          fsm_version: string | null;
          id: number;
          reenter: boolean | null;
          source: string;
          target: string[] | null;
        }[];
        SetofOptions: {
          from: "*";
          to: "fsm_transitions";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      send_event_to_async_operation_queue_with_event_logs_v2: {
        Args: {
          input_async_operation_fn_name: string;
          input_async_operation_queue_name: string;
          input_async_operation_queue_type: string;
          input_async_operation_queue_version: string;
          input_error_message?: string;
          input_event_action_type: string;
          input_event_data: Json;
          input_event_delay?: number;
          input_event_name: string;
          input_event_output?: Json;
          input_event_status?: string;
          input_execution_duration?: number;
          input_execution_finished_at?: string;
          input_execution_started_at?: string;
          input_send_to_parent_queue_id: string;
          input_send_to_parent_queue_id_event_name: string;
          input_send_to_parent_queue_type: string;
        };
        Returns: Json;
      };
      send_event_to_fsm_queue_with_event_logs_v2: {
        Args: {
          input_error_message?: string;
          input_event_action_type: string;
          input_event_data: Json;
          input_event_delay?: number;
          input_event_name: string;
          input_event_output?: Json;
          input_event_source?: Json;
          input_event_status?: string;
          input_execution_duration?: number;
          input_execution_finished_at?: string;
          input_execution_started_at?: string;
          input_fsm_instance_id: string;
          input_fsm_instance_id_fsm_type: string;
          input_fsm_instance_id_fsm_version: string;
        };
        Returns: Json;
      };
      sql_lca_for_transition: { Args: { transition: Json }; Returns: unknown };
      sql_lca_from_array: { Args: { paths: unknown[] }; Returns: unknown };
      start_async_operation_for_worker_v2: {
        Args: {
          action_type: string;
          async_operation_language: string;
          async_operation_type: string;
          async_operation_version: string;
          input: Json;
          invoke_id: string;
          parent_fsm_instance_id: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
          src: string;
        };
        Returns: Json;
      };
      start_child_fsm_v2: {
        Args: {
          fsm_name: string;
          fsm_version: string;
          input: Json;
          invoke_id: string;
          parent_fsm_instance_id: string;
          src: string;
        };
        Returns: Json;
      };
      start_invoked_async_operation_v2: {
        Args: {
          action_type: string;
          async_operation_language: string;
          async_operation_type: string;
          async_operation_version: string;
          input: Json;
          invoke_id: string;
          parent_fsm_instance_id: string;
          parent_fsm_name: string;
          parent_fsm_version: string;
          src: string;
        };
        Returns: Json;
      };
      stop_child_fsm_v2: {
        Args: { input_child_fsm_instance_id: string };
        Returns: Json;
      };
      stop_event_for_fsm_worker_v1: {
        Args: { input_fsm_instance_id: string };
        Returns: Json;
      };
      stop_event_for_fsm_worker_v2: {
        Args: { input_fsm_instance_id: string };
        Returns: Json;
      };
      stop_fsm_instance_v2: {
        Args: { input_event_name?: string; input_fsm_instance_id: string };
        Returns: Json;
      };
      stop_invoked_async_operation_v2: {
        Args: { input_entry: Json };
        Returns: Json;
      };
      test_event_transition_for_entry_v1: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
        };
        Returns: Json;
      };
      test_event_transition_for_entry_v2: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
        };
        Returns: Json;
      };
      test_jsonb_roundtrip: {
        Args: { input_jsonb: Json };
        Returns: {
          original: Json;
          paths: string[];
          reconstructed: Json;
        }[];
      };
      tx_now: { Args: never; Returns: string };
      unassign_scheduled_for_fsmlet: {
        Args: { input_fsm_modules?: Json; input_fsmlet_id: string };
        Returns: number;
      };
      unassign_scheduled_for_stale_fsmlets: {
        Args: { input_stale_threshold_seconds?: number };
        Returns: number;
      };
      unlock_fsm_instance: {
        Args: { input_fsm_instance_id: string };
        Returns: boolean;
      };
      verify_api_key: { Args: { input_key_hash: string }; Returns: string };
      version: { Args: never; Returns: string };
      wall_now: { Args: never; Returns: string };
    };
    Enums: {
      async_operation_language: "typescript" | "python" | "rust" | "go" | "llm";
      async_operation_type:
        | "internalAsyncOperation"
        | "sharedAsyncOperation"
        | "fsm";
      fsm_history_type: "shallow" | "deep";
      fsm_root_type: "compound" | "parallel";
      fsm_state_type: "atomic" | "compound" | "parallel" | "final" | "history";
    };
    CompositeTypes: {
      ancestor_states_result_v1: {
        ancestor_states_to_enter: string[] | null;
        ancestor_states_for_default_entry: string[] | null;
      };
      ancestor_states_result_v2: {
        ancestor_states_to_enter: string[] | null;
        ancestor_states_for_default_entry: string[] | null;
      };
      descendant_states_result_v1: {
        descendant_states_to_enter: string[] | null;
        descendant_states_for_default_entry: string[] | null;
      };
      descendant_states_result_v2: {
        descendant_states_to_enter: string[] | null;
        descendant_states_for_default_entry: string[] | null;
      };
      fsm_event_data_v2: {
        eventType: string | null;
        eventPayload: Json | null;
        actionType: string | null;
      };
      fsm_queue_msg_data_v2: {
        eventData:
          | Database["fsm_core"]["CompositeTypes"]["fsm_event_data_v2"]
          | null;
        queueId: string | null;
        queueType: string | null;
        queueVersion: string | null;
        sendToParentQueueId: string | null;
        sendToParentQueueType: string | null;
        sendToParentQueueIdEventName: string | null;
        queueMsgId: number | null;
        queueMsgDelay: number | null;
        queueFnName: string | null;
      };
    };
  };
  pgmq: {
    Tables: {
      meta: {
        Row: {
          created_at: string;
          is_partitioned: boolean;
          is_unlogged: boolean;
          queue_name: string;
        };
        Insert: {
          created_at?: string;
          is_partitioned: boolean;
          is_unlogged: boolean;
          queue_name: string;
        };
        Update: {
          created_at?: string;
          is_partitioned?: boolean;
          is_unlogged?: boolean;
          queue_name?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      _belongs_to_pgmq: { Args: { table_name: string }; Returns: boolean };
      _ensure_pg_partman_installed: { Args: never; Returns: undefined };
      _get_partition_col: {
        Args: { partition_interval: string };
        Returns: string;
      };
      _get_pg_partman_major_version: { Args: never; Returns: number };
      _get_pg_partman_schema: { Args: never; Returns: string };
      archive:
        | { Args: { msg_id: number; queue_name: string }; Returns: boolean }
        | {
          Args: { msg_ids: number[]; queue_name: string };
          Returns: number[];
        };
      convert_archive_partitioned: {
        Args: {
          leading_partition?: number;
          partition_interval?: string;
          retention_interval?: string;
          table_name: string;
        };
        Returns: undefined;
      };
      create: { Args: { queue_name: string }; Returns: undefined };
      create_non_partitioned: {
        Args: { queue_name: string };
        Returns: undefined;
      };
      create_partitioned: {
        Args: {
          partition_interval?: string;
          queue_name: string;
          retention_interval?: string;
        };
        Returns: undefined;
      };
      create_unlogged: { Args: { queue_name: string }; Returns: undefined };
      delete:
        | { Args: { msg_id: number; queue_name: string }; Returns: boolean }
        | {
          Args: { msg_ids: number[]; queue_name: string };
          Returns: number[];
        };
      detach_archive: { Args: { queue_name: string }; Returns: undefined };
      drop_queue: { Args: { queue_name: string }; Returns: boolean };
      format_table_name: {
        Args: { prefix: string; queue_name: string };
        Returns: string;
      };
      list_queues: {
        Args: never;
        Returns: Database["pgmq"]["CompositeTypes"]["queue_record"][];
        SetofOptions: {
          from: "*";
          to: "queue_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      metrics: {
        Args: { queue_name: string };
        Returns: Database["pgmq"]["CompositeTypes"]["metrics_result"];
        SetofOptions: {
          from: "*";
          to: "metrics_result";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      metrics_all: {
        Args: never;
        Returns: Database["pgmq"]["CompositeTypes"]["metrics_result"][];
        SetofOptions: {
          from: "*";
          to: "metrics_result";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      pop: {
        Args: { queue_name: string };
        Returns: Database["pgmq"]["CompositeTypes"]["message_record"][];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      purge_queue: { Args: { queue_name: string }; Returns: number };
      read: {
        Args: { qty: number; queue_name: string; vt: number };
        Returns: Database["pgmq"]["CompositeTypes"]["message_record"][];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      read_with_poll: {
        Args: {
          max_poll_seconds?: number;
          poll_interval_ms?: number;
          qty: number;
          queue_name: string;
          vt: number;
        };
        Returns: Database["pgmq"]["CompositeTypes"]["message_record"][];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      send: {
        Args: { delay?: number; msg: Json; queue_name: string };
        Returns: number[];
      };
      send_batch: {
        Args: { delay?: number; msgs: Json[]; queue_name: string };
        Returns: number[];
      };
      set_vt: {
        Args: { msg_id: number; queue_name: string; vt: number };
        Returns: Database["pgmq"]["CompositeTypes"]["message_record"][];
        SetofOptions: {
          from: "*";
          to: "message_record";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      validate_queue_name: { Args: { queue_name: string }; Returns: undefined };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      message_record: {
        msg_id: number | null;
        read_ct: number | null;
        enqueued_at: string | null;
        vt: string | null;
        message: Json | null;
      };
      metrics_result: {
        queue_name: string | null;
        queue_length: number | null;
        newest_msg_age_sec: number | null;
        oldest_msg_age_sec: number | null;
        total_messages: number | null;
        scrape_time: string | null;
      };
      queue_record: {
        queue_name: string | null;
        is_partitioned: boolean | null;
        is_unlogged: boolean | null;
        created_at: string | null;
      };
    };
  };
  public: {
    Tables: {
      [_ in never]: never;
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      test_event_transition_for_exit_v2: {
        Args: {
          event_name: string;
          fsm_name_param: string;
          fsm_version_param: string;
          input_state_node_set: string[];
        };
        Returns: Json;
      };
      text2ltree: { Args: { "": string }; Returns: unknown };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema =
  DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof (
      & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
        "Tables"
      ]
      & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
        "Views"
      ]
    )
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? (
    & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    & DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Views"
    ]
  )[TableName] extends {
    Row: infer R;
  } ? R
  : never
  : DefaultSchemaTableNameOrOptions extends keyof (
    & DefaultSchema["Tables"]
    & DefaultSchema["Views"]
  ) ? (
      & DefaultSchema["Tables"]
      & DefaultSchema["Views"]
    )[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R;
    } ? R
    : never
  : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
    "Tables"
  ][TableName] extends {
    Insert: infer I;
  } ? I
  : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I;
    } ? I
    : never
  : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
      "Tables"
    ]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]][
    "Tables"
  ][TableName] extends {
    Update: infer U;
  } ? U
  : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U;
    } ? U
    : never
  : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]][
      "Enums"
    ]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][
    EnumName
  ]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  } ? keyof DatabaseWithoutInternals[
      PublicCompositeTypeNameOrOptions["schema"]
    ]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
} ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]][
    "CompositeTypes"
  ][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never;

export const Constants = {
  fsm_core: {
    Enums: {
      async_operation_language: ["typescript", "python", "rust", "go", "llm"],
      async_operation_type: [
        "internalAsyncOperation",
        "sharedAsyncOperation",
        "fsm",
      ],
      fsm_history_type: ["shallow", "deep"],
      fsm_root_type: ["compound", "parallel"],
      fsm_state_type: ["atomic", "compound", "parallel", "final", "history"],
    },
  },
  pgmq: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const;
