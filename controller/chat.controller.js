const { ChatMessage, User, Appointment, Doctor, Patient, Consultation } = require("../models");
const { Op, literal, fn, col } = require("sequelize");
const sequelize = require("../config/database").sequelize;
const admin = require("../config/firebase");
const { upload, getFileType } = require("../middleware/multer");

// Get chat history for a specific appointment (admin monitoring)
exports.getAppointmentChatHistory = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { appointmentId } = req.params;

    if (!appointmentId) {
      return res.status(400).json({ 
        status: 0, 
        message: "Appointment ID is required" 
      });
    }

    // Convert appointmentId to integer
    const numericAppointmentId = parseInt(appointmentId, 10);

    // Get appointment details
    const appointment = await Appointment.findByPk(numericAppointmentId, {
      include: [
        { model: Doctor, as: "doctor", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] },
        { model: Patient, as: "patient", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] }
      ]
    });

    if (!appointment) {
      return res.status(404).json({ 
        status: 0, 
        message: "Appointment not found" 
      });
    }

    // Get doctor and patient user IDs
    const doctorUserId = appointment.doctor.user.id;
    const patientUserId = appointment.patient.user.id;

    // Get all messages for this appointment
    const messages = await ChatMessage.findAll({
      where: {
        appointmentId: numericAppointmentId
      },
      order: [["createdAt", "ASC"]],
      include: [
        { model: User, as: "sender", attributes: ["id", "name", "image"] },
        { model: User, as: "receiver", attributes: ["id", "name", "image"] }
      ]
    });

    return res.status(200).json({
      status: 1,
      message: "Appointment chat history retrieved successfully",
      data: {
        appointment: {
          id: appointment.id,
          appointmentId: appointment.appointmentId,
          appointmentDateTime: appointment.appointmentDateTime,
          status: appointment.status,
          doctor: {
            id: doctorUserId,
            name: appointment.doctor.user.name,
            image: appointment.doctor.user.image
          },
          patient: {
            id: patientUserId,
            name: appointment.patient.user.name,
            image: appointment.patient.user.image
          }
        },
        messages: messages
      }
    });
  } catch (error) {
    console.error("❌ Error fetching appointment chat history:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get chat history with another user
exports.getChatHistory = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { otherUserId } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const offset = (page - 1) * limit;

    if (!otherUserId) {
      return res.status(400).json({ 
        status: 0, 
        message: "Other User ID is required" 
      });
    }

    // Convert otherUserId to integer
    const numericOtherUserId = parseInt(otherUserId, 10);

    // Check if patient has paid appointment with doctor
    if (req.user.role === "patient") {
      // Check if receiver is admin - admin chat doesn't require payment
      const receiverUser = await User.findByPk(numericOtherUserId);
      if (receiverUser && receiverUser.role === "admin") {
        // Allow admin chat without payment restriction - skip all checks
        console.log("Chat with admin - no payment check required");
      } else {
        // Payment check for doctor chat
        const patient = await Patient.findOne({ where: { userId: currentUserId } });
        console.log("Chat check - Patient:", patient?.id, "Doctor User ID:", numericOtherUserId);
        if (patient) {
          // Get Doctor ID from User ID
          const doctor = await Doctor.findOne({ where: { userId: numericOtherUserId } });
          console.log("Doctor found:", doctor?.id);
          
          if (!doctor) {
            return res.status(403).json({
              status: 0,
              message: "Doctor not found"
            });
          }

          const paidAppointment = await Appointment.findOne({
            where: {
              patientId: patient.id,
              doctorId: doctor.id,
              status: "paid"
            }
          });
          console.log("Paid appointment found:", paidAppointment);
          if (!paidAppointment) {
            return res.status(403).json({
              status: 0,
              message: "You can only chat with doctors after completing payment"
            });
          }
        }
      }
    } else if (req.user.role === "admin") {
      // Admin can chat with anyone without restrictions
      console.log("Admin chat - no restrictions");
    }

    const { count, rows: messages } = await ChatMessage.findAndCountAll({
      where: {
        [Op.or]: [
          { senderId: currentUserId, receiverId: numericOtherUserId },
          { senderId: numericOtherUserId, receiverId: currentUserId }
        ]
      },
      order: [["createdAt", "DESC"]],
      limit,
      offset,
      include: [
        { model: User, as: "sender", attributes: ["id", "name", "image"] },
        { model: User, as: "receiver", attributes: ["id", "name", "image"] }
      ]
    });

    // Reverse messages to show in chronological order
    const chronologicalMessages = messages.reverse();

    // Mark messages sent by the other user to current user as read
    await ChatMessage.update(
      { isRead: true },
      {
        where: {
          senderId: numericOtherUserId,
          receiverId: currentUserId,
          isRead: false
        }
      }
    );

    return res.status(200).json({
      status: 1,
      message: "Chat history retrieved successfully",
      data: chronologicalMessages,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit),
        totalMessages: count,
        hasMore: page < Math.ceil(count / limit)
      }
    });
  } catch (error) {
    console.error("❌ Error fetching chat history:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get chat history grouped by last 3 appointments
exports.getChatHistoryByAppointments = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    
    const { otherUserId } = req.params;
    console.log("Other user ID:", otherUserId);
    console.log("Current user ID:", currentUserId);

    if (!otherUserId) {
      return res.status(400).json({ 
        status: 0, 
        message: "Other User ID is required" 
      });
    }

    // Convert otherUserId to integer
    const numericOtherUserId = parseInt(otherUserId, 10);

    // Check if either user is admin - admin chat doesn't require appointment logic
    const receiverUser = await User.findByPk(numericOtherUserId);
    const currentUser = await User.findByPk(currentUserId);
    
    if ((receiverUser && receiverUser.role === "admin") || (currentUser && currentUser.role === "admin")) {
      console.log("Admin chat - no appointment grouping needed");
      
      // Fetch all messages between admin and patient
      const messages = await ChatMessage.findAll({
        where: {
          [Op.or]: [
            { senderId: currentUserId, receiverId: numericOtherUserId },
            { senderId: numericOtherUserId, receiverId: currentUserId }
          ]
        },
        order: [["createdAt", "ASC"]],
        include: [
          { model: User, as: "sender", attributes: ["id", "name", "image"] },
          { model: User, as: "receiver", attributes: ["id", "name", "image"] }
        ]
      });

      console.log("Messages found:", messages.length);
      console.log("Query conditions:", {
        currentUserId,
        numericOtherUserId,
        conditions: [
          { senderId: currentUserId, receiverId: numericOtherUserId },
          { senderId: numericOtherUserId, receiverId: currentUserId }
        ]
      });

      // Mark messages as read
      await ChatMessage.update(
        { isRead: true },
        {
          where: {
            senderId: numericOtherUserId,
            receiverId: currentUserId,
            isRead: false
          }
        }
      );

      // Return admin chat in same format but without appointment grouping
      return res.status(200).json({
        status: 1,
        message: "Admin chat history retrieved successfully",
        data: [
          {
            appointment: {
              id: null,
              appointmentId: "ADMIN_CHAT",
              appointmentDateTime: new Date(),
              status: "admin",
              isCurrent: true
            },
            messages: messages
          }
        ]
      });
    }

    // Check if current user is admin - admin chat doesn't require appointment logic
    if (req.user.role === "admin") {
      console.log("Admin fetching chat history with patient - no appointment grouping needed");
      
      // Fetch all messages between admin and patient
      const messages = await ChatMessage.findAll({
        where: {
          [Op.or]: [
            { senderId: currentUserId, receiverId: numericOtherUserId },
            { senderId: numericOtherUserId, receiverId: currentUserId }
          ]
        },
        order: [["createdAt", "ASC"]],
        include: [
          { model: User, as: "sender", attributes: ["id", "name", "image"] },
          { model: User, as: "receiver", attributes: ["id", "name", "image"] }
        ]
      });

      console.log("Messages found for admin chat:", messages.length);

      // Mark messages as read
      await ChatMessage.update(
        { isRead: true },
        {
          where: {
            senderId: numericOtherUserId,
            receiverId: currentUserId,
            isRead: false
          }
        }
      );

      // Return admin chat in same format but without appointment grouping
      return res.status(200).json({
        status: 1,
        message: "Admin chat history retrieved successfully",
        data: [
          {
            appointment: {
              id: null,
              appointmentId: "ADMIN_CHAT",
              appointmentDateTime: new Date(),
              status: "admin",
              isCurrent: true
            },
            messages: messages
          }
        ]
      });
    }

    // Get patient and doctor IDs
    let patientId, doctorId;
    if (req.user.role === "patient") {
      const patient = await Patient.findOne({ where: { userId: currentUserId } });
      if (!patient) {
        return res.status(404).json({ status: 0, message: "Patient not found" });
      }
      patientId = patient.id;
      const doctor = await Doctor.findOne({ where: { userId: numericOtherUserId } });
      if (!doctor) {
        return res.status(404).json({ status: 0, message: "Doctor not found" });
      }
      doctorId = doctor.id;
    } else if (req.user.role === "doctor") {
      const doctor = await Doctor.findOne({ where: { userId: currentUserId } });
      if (!doctor) {
        return res.status(404).json({ status: 0, message: "Doctor not found" });
      }
      doctorId = doctor.id;
      const patient = await Patient.findOne({ where: { userId: numericOtherUserId } });
      if (!patient) {
        return res.status(404).json({ status: 0, message: "Patient not found" });
      }
      patientId = patient.id;
    } else {
      return res.status(403).json({ status: 0, message: "Unauthorized role" });
    }

    // Get all appointments between this doctor and patient.
    // Include every status that can carry chat messages - pending and
    // payment_pending appointments also need a thread, otherwise messages
    // tagged to them become orphaned and invisible after refresh.
    const appointments = await Appointment.findAll({
      where: {
        patientId: patientId,
        doctorId: doctorId,
        status: { [Op.in]: ["pending", "accepted", "payment_pending", "paid", "completed"] }
      },
      order: [["appointmentDateTime", "ASC"]] // Oldest first
    });

    // Find the most recent accepted/active appointment (current).
    // Pending requests and completed appointments never count as current.
    const currentAppointment = appointments
      .filter(apt => ["accepted", "payment_pending", "paid"].includes(apt.status))
      .sort((a, b) => new Date(b.appointmentDateTime) - new Date(a.appointmentDateTime))[0];

    // For each appointment, fetch the messages
    const appointmentConversations = await Promise.all(
      appointments.map(async (appointment) => {
        const messages = await ChatMessage.findAll({
          where: {
            appointmentId: appointment.id,
            [Op.or]: [
              { senderId: currentUserId, receiverId: numericOtherUserId },
              { senderId: numericOtherUserId, receiverId: currentUserId }
            ]
          },
          order: [["createdAt", "ASC"]],
          include: [
            { model: User, as: "sender", attributes: ["id", "name", "image"] },
            { model: User, as: "receiver", attributes: ["id", "name", "image"] }
          ]
        });

        // Mark as current if it matches the current appointment
        const isCurrent = currentAppointment && appointment.id === currentAppointment.id;

        return {
          appointment: {
            id: appointment.id,
            appointmentId: appointment.appointmentId,
            appointmentDateTime: appointment.appointmentDateTime,
            status: appointment.status,
            isCurrent: isCurrent
          },
          messages: messages
        };
      })
    );

    // Also fetch messages without appointmentId (legacy messages) and
    // messages tagged to appointments not in the list above (orphans)
    const knownAppointmentIds = appointments.map(a => a.id);
    const legacyMessages = await ChatMessage.findAll({
      where: {
        [Op.or]: [
          { appointmentId: null },
          { appointmentId: { [Op.notIn]: knownAppointmentIds } }
        ],
        [Op.or]: [
          { senderId: currentUserId, receiverId: numericOtherUserId },
          { senderId: numericOtherUserId, receiverId: currentUserId }
        ]
      },
      order: [["createdAt", "ASC"]],
      include: [
        { model: User, as: "sender", attributes: ["id", "name", "image"] },
        { model: User, as: "receiver", attributes: ["id", "name", "image"] }
      ]
    });

    // If there are legacy messages, add them at the beginning
    if (legacyMessages.length > 0) {
      appointmentConversations.unshift({
        appointment: {
          id: null,
          appointmentId: "LEGACY",
          appointmentDateTime: new Date(),
          status: "previous",
          isCurrent: false
        },
        messages: legacyMessages
      });
    }

    // Mark all messages as read
    await ChatMessage.update(
      { isRead: true },
      {
        where: {
          senderId: numericOtherUserId,
          receiverId: currentUserId,
          isRead: false
        }
      }
    );

    // Whether the current user can send messages in this chat.
    // Patient: needs a paid appointment. Doctor: needs an accepted or later
    // appointment (pending requests and fully completed histories are read-only).
    const canSendMessage = req.user.role === "patient"
      ? appointments.some(a => a.status === "paid")
      : appointments.some(a => ["accepted", "payment_pending", "paid"].includes(a.status));

    // Past appointments: for doctors, show ALL of this patient's past
    // appointments including ones with other doctors (top of chat).
    let pastAppointments = [];
    if (req.user.role === "doctor") {
      const pastApts = await Appointment.findAll({
        where: {
          patientId: patientId,
          status: { [Op.in]: ["completed", "cancelled", "rejected"] }
        },
        include: [
          {
            model: Doctor,
            as: "doctor",
            attributes: ["id"],
            include: [{ model: User, as: "user", attributes: ["id", "name"] }]
          }
        ],
        order: [["appointmentDateTime", "DESC"]],
        limit: 20
      });

      const pastAptIds = pastApts.map(a => a.id);
      const pastConsultations = pastAptIds.length
        ? await Consultation.findAll({
            where: { appointmentId: { [Op.in]: pastAptIds } },
            attributes: ["appointmentId", "status"]
          })
        : [];
      const consultationStatusMap = new Map(pastConsultations.map(c => [c.appointmentId, c.status]));

      pastAppointments = pastApts.map(a => ({
        id: a.id,
        appointmentId: a.appointmentId,
        appointmentDateTime: a.appointmentDateTime,
        status: a.status,
        reason: a.reason,
        doctorName: a.doctor?.user?.name || null,
        isOwn: a.doctorId === doctorId,
        consultationStatus: consultationStatusMap.get(a.id) || null
      }));
    }

    return res.status(200).json({
      status: 1,
      message: "Chat history by appointments retrieved successfully",
      canSendMessage,
      pastAppointments,
      data: appointmentConversations
    });
  } catch (error) {
    console.error("❌ Error fetching chat history by appointments:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get contacts list (all doctors/patients we have appointments or chat history with)
exports.getContacts = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const role = req.user.role;

    let contactUserIds = new Set();

    // 1. Get contacts from appointments
    if (role === "patient") {
      const patient = await Patient.findOne({ where: { userId: currentUserId } });
      if (patient) {
        const appointments = await Appointment.findAll({
          where: { 
            patientId: patient.id,
            status: "paid"
          },
          include: [
            {
              model: Doctor,
              as: "doctor",
              include: [{ model: User, as: "user", attributes: ["id"] }]
            }
          ]
        });
        appointments.forEach(app => {
          if (app.doctor && app.doctor.user) {
            contactUserIds.add(app.doctor.user.id);
          }
        });
      }
    } else if (role === "doctor") {
      const doctor = await Doctor.findOne({ where: { userId: currentUserId } });
      if (doctor) {
        const appointments = await Appointment.findAll({
          where: { doctorId: doctor.id },
          include: [
            {
              model: Patient,
              as: "patient",
              include: [{ model: User, as: "user", attributes: ["id"] }]
            }
          ]
        });
        appointments.forEach(app => {
          if (app.patient && app.patient.user) {
            contactUserIds.add(app.patient.user.id);
          }
        });
      }
    } else if (role === "admin") {
      // Admin gets contacts from chat history (patients who have messaged admin)
      const chatMessages = await ChatMessage.findAll({
        where: {
          [Op.or]: [{ senderId: currentUserId }, { receiverId: currentUserId }]
        },
        attributes: ["senderId", "receiverId"]
      });

      chatMessages.forEach(msg => {
        if (msg.senderId !== currentUserId) contactUserIds.add(msg.senderId);
        if (msg.receiverId !== currentUserId) contactUserIds.add(msg.receiverId);
      });
    }

    // 2. Add admin contacts for patients (support chat)
    if (role === "patient") {
      const admins = await User.findAll({
        where: { role: "admin" },
        attributes: ["id"]
      });
      admins.forEach(admin => {
        contactUserIds.add(admin.id);
      });
    }

    // 3. Get contacts from ChatMessage history (just in case they chatted but no appointment records are there)
    // Skip for admin since we already did this above
    if (role !== "admin") {
      const chatMessages = await ChatMessage.findAll({
        where: {
          [Op.or]: [{ senderId: currentUserId }, { receiverId: currentUserId }]
        },
        attributes: ["senderId", "receiverId"]
      });

      chatMessages.forEach(msg => {
        if (msg.senderId !== currentUserId) contactUserIds.add(msg.senderId);
        if (msg.receiverId !== currentUserId) contactUserIds.add(msg.receiverId);
      });
    }

    const contactIdsArray = Array.from(contactUserIds);
    if (contactIdsArray.length === 0) {
      return res.status(200).json({ 
        status: 1, 
        data: [] 
      });
    }

    // 4. Fetch user details for all contacts
    const contacts = await User.findAll({
      where: { id: contactIdsArray },
      attributes: ["id", "name", "email", "mobile", "role", "image"],
      include: [
        { model: Doctor, as: "doctorProfile", attributes: ["specialization", "qualification"] },
        { model: Patient, as: "patientProfile", attributes: ["gender", "city"] }
      ]
    });

    // 5. Fetch all last messages using a simpler approach
    // Get all messages and then filter for the latest per conversation
    const allMessages = await ChatMessage.findAll({
      where: {
        [Op.or]: [
          { senderId: currentUserId },
          { receiverId: currentUserId }
        ]
      },
      order: [["createdAt", "DESC"]],
      attributes: ['senderId', 'receiverId', 'message', 'createdAt']
    });

    // Group by conversation and get the latest message for each
    const lastMessageMap = {};
    allMessages.forEach(msg => {
      const conversationId = msg.senderId === currentUserId ? msg.receiverId : msg.senderId;
      if (!lastMessageMap[conversationId]) {
        lastMessageMap[conversationId] = msg;
      }
    });

    // 6. Fetch all unread counts in a single query
    const unreadCounts = await ChatMessage.findAll({
      where: {
        receiverId: currentUserId,
        isRead: false
      },
      attributes: [
        'senderId',
        [fn('COUNT', col('id')), 'count']
      ],
      group: ['senderId'],
      raw: true
    });

    const unreadCountMap = {};
    unreadCounts.forEach(row => {
      unreadCountMap[row.senderId] = parseInt(row.count);
    });

    // 7. Format contacts with metadata
    const contactsWithMeta = contacts.map(contact => {
      const contactData = contact.toJSON();

      // Use image path directly without adding /uploads prefix
      const imageUrl = contactData.image
        ? (contactData.image.startsWith("http") 
          ? contactData.image 
          : `${process.env.API_URL || 'http://localhost:5000'}/${contactData.image}`)
        : null;

      return {
        id: contactData.id,
        name: contactData.name,
        email: contactData.email,
        mobile: contactData.mobile,
        role: contactData.role,
        image: imageUrl,
        specialization: contactData.doctorProfile?.specialization || null,
        qualification: contactData.doctorProfile?.qualification || null,
        gender: contactData.patientProfile?.gender || null,
        city: contactData.patientProfile?.city || null,
        lastMessage: lastMessageMap[contactData.id] || null,
        unreadCount: unreadCountMap[contactData.id] || 0
      };
    });

    // Sort: For patients, admins first, then contacts with messages (by latest message time), then alphabetical order
    if (role === "patient") {
      contactsWithMeta.sort((a, b) => {
        // Admins always first
        if (a.role === "admin" && b.role !== "admin") return -1;
        if (b.role === "admin" && a.role !== "admin") return 1;
        
        // Then sort by message activity
        if (a.lastMessage && b.lastMessage) {
          return new Date(b.lastMessage.createdAt) - new Date(a.lastMessage.createdAt);
        }
        if (a.lastMessage) return -1;
        if (b.lastMessage) return 1;
        return a.name.localeCompare(b.name);
      });
    } else if (role === "admin") {
      // For admin, sort by most recent message activity first
      contactsWithMeta.sort((a, b) => {
        if (a.lastMessage && b.lastMessage) {
          return new Date(b.lastMessage.createdAt) - new Date(a.lastMessage.createdAt);
        }
        if (a.lastMessage) return -1;
        if (b.lastMessage) return 1;
        return a.name.localeCompare(b.name);
      });
    } else {
      // For other roles, standard sorting
      contactsWithMeta.sort((a, b) => {
        if (a.lastMessage && b.lastMessage) {
          return new Date(b.lastMessage.createdAt) - new Date(a.lastMessage.createdAt);
        }
        if (a.lastMessage) return -1;
        if (b.lastMessage) return 1;
        return a.name.localeCompare(b.name);
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Contacts retrieved successfully",
      data: contactsWithMeta
    });
  } catch (error) {
    console.error("❌ Error fetching chat contacts:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get details for a single contact by user ID (to allow starting a chat with someone not already in history/appointments)
exports.getContactById = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ 
        status: 0, 
        message: "User ID is required" 
      });
    }

    // Convert userId to integer
    const numericUserId = parseInt(userId, 10);

    const contact = await User.findByPk(numericUserId, {
      attributes: ["id", "name", "email", "mobile", "role", "image"],
      include: [
        { model: Doctor, as: "doctorProfile", attributes: ["specialization", "qualification"] },
        { model: Patient, as: "patientProfile", attributes: ["gender", "city"] }
      ]
    });

    if (!contact) {
      return res.status(404).json({
        status: 0,
        message: "User not found"
      });
    }

    const contactData = contact.toJSON();
    const imageUrl = contactData.image
      ? (contactData.image.startsWith("http") 
        ? contactData.image 
        : `${process.env.API_URL || 'http://localhost:5000'}/uploads/${contactData.image}`)
      : null;

    const formattedContact = {
      id: contactData.id,
      name: contactData.name,
      email: contactData.email,
      mobile: contactData.mobile,
      role: contactData.role,
      image: imageUrl,
      specialization: contactData.doctorProfile?.specialization || null,
      qualification: contactData.doctorProfile?.qualification || null,
      gender: contactData.patientProfile?.gender || null,
      city: contactData.patientProfile?.city || null,
      lastMessage: null,
      unreadCount: 0
    };

    return res.status(200).json({
      status: 1,
      message: "Contact retrieved successfully",
      data: formattedContact
    });
  } catch (error) {
    console.error("❌ Error fetching contact by ID:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Edit a message
exports.editMessage = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { messageId } = req.params;
    const { message } = req.body;

    if (!messageId || !message || message.trim() === "") {
      return res.status(400).json({ 
        status: 0, 
        message: "Message ID and content are required" 
      });
    }

    // Convert messageId to integer
    const numericMessageId = parseInt(messageId, 10);

    // Find the message
    const chatMessage = await ChatMessage.findByPk(numericMessageId);

    if (!chatMessage) {
      return res.status(404).json({
        status: 0,
        message: "Message not found"
      });
    }

    // Check if user is the sender
    if (chatMessage.senderId !== currentUserId) {
      return res.status(403).json({
        status: 0,
        message: "You can only edit your own messages"
      });
    }

    // Update the message
    await chatMessage.update({ message: message.trim() });

    // Get updated message with sender info
    const updatedMessage = await ChatMessage.findByPk(messageId, {
      include: [
        { model: User, as: "sender", attributes: ["id", "name", "image"] },
        { model: User, as: "receiver", attributes: ["id", "name", "image"] }
      ]
    });

    return res.status(200).json({
      status: 1,
      message: "Message updated successfully",
      data: updatedMessage
    });
  } catch (error) {
    console.error("❌ Error editing message:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Delete a message
exports.deleteMessage = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { messageId } = req.params;

    if (!messageId) {
      return res.status(400).json({ 
        status: 0, 
        message: "Message ID is required" 
      });
    }

    // Convert messageId to integer
    const numericMessageId = parseInt(messageId, 10);

    // Find the message
    const chatMessage = await ChatMessage.findByPk(numericMessageId);

    if (!chatMessage) {
      return res.status(404).json({
        status: 0,
        message: "Message not found"
      });
    }

    // Check if user is the sender
    if (chatMessage.senderId !== currentUserId) {
      return res.status(403).json({
        status: 0,
        message: "You can only delete your own messages"
      });
    }

    // Delete the message
    await chatMessage.destroy();

    return res.status(200).json({
      status: 1,
      message: "Message deleted successfully",
      data: { id: messageId }
    });
  } catch (error) {
    console.error("❌ Error deleting message:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Upload attachment
exports.uploadAttachment = async (req, res) => {
  try {
    // Only doctors can upload attachments
    if (req.user.role !== "doctor") {
      return res.status(403).json({
        status: 0,
        message: "Only doctors can upload attachments"
      });
    }

    if (!req.file) {
      return res.status(400).json({
        status: 0,
        message: "No file uploaded"
      });
    }

    const attachmentUrl = `${process.env.API_URL || 'http://localhost:5000'}/uploads/${req.file.filename}`;
    const attachmentType = getFileType(req.file.mimetype);

    return res.status(200).json({
      status: 1,
      message: "File uploaded successfully",
      data: {
        url: attachmentUrl,
        type: attachmentType,
        name: req.file.originalname,
        size: req.file.size
      }
    });
  } catch (error) {
    console.error("❌ Error uploading attachment:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Send simple message
exports.sendMessage = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { receiverId, message, appointmentId, attachmentUrl, attachmentType, attachmentName, attachmentSize } = req.body;

    if (!receiverId) {
      return res.status(400).json({
        status: 0,
        message: "Receiver ID is required"
      });
    }

    if (!message && !attachmentUrl) {
      return res.status(400).json({
        status: 0,
        message: "Message or attachment is required"
      });
    }

    // Patient -> Doctor chat requires an active paid appointment.
    // Doctor -> Patient chat requires an appointment the doctor has
    // accepted (pending requests can't be chatted). Once all appointments
    // are completed/cancelled/rejected, chat closes for both until a new
    // appointment is accepted. Admin chats unrestricted.
    const receiverUser = await User.findByPk(parseInt(receiverId, 10), { attributes: ["id", "role"] });
    const isPatientToDoctor = req.user.role === "patient" && receiverUser?.role === "doctor";
    const isDoctorToPatient = req.user.role === "doctor" && receiverUser?.role === "patient";

    if (isPatientToDoctor || isDoctorToPatient) {
      let patientId, doctorId;
      if (req.user.role === "patient") {
        const patient = await Patient.findOne({ where: { userId: currentUserId } });
        const doctor = await Doctor.findOne({ where: { userId: parseInt(receiverId, 10) } });
        patientId = patient?.id;
        doctorId = doctor?.id;
      } else {
        const doctor = await Doctor.findOne({ where: { userId: currentUserId } });
        const patient = await Patient.findOne({ where: { userId: parseInt(receiverId, 10) } });
        doctorId = doctor?.id;
        patientId = patient?.id;
      }

      const whereBase = { patientId, doctorId };
      const activeAppointment = patientId && doctorId
        ? await Appointment.findOne({
            where: isPatientToDoctor
              ? { ...whereBase, status: "paid" }
              : { ...whereBase, status: ["accepted", "payment_pending", "paid"] },
            order: [["appointmentDateTime", "DESC"]]
          })
        : null;

      if (!activeAppointment) {
        return res.status(403).json({
          status: 0,
          message: isPatientToDoctor
            ? "Chat is only available when an appointment payment is completed"
            : "Chat is closed - no active appointment with this patient"
        });
      }
    }

    // Create message with optional attachment
    const chatMessage = await ChatMessage.create({
      senderId: currentUserId,
      receiverId: parseInt(receiverId, 10),
      message: message || null,
      messageType: attachmentUrl ? 'text' : 'text', // Keeping as text for simplicity
      isRead: false,
      appointmentId: appointmentId || null,
      attachmentUrl: attachmentUrl || null,
      attachmentType: attachmentType || null,
      attachmentName: attachmentName || null,
      attachmentSize: attachmentSize || null
    });

    // Get sender info
    const sender = await User.findByPk(currentUserId, {
      attributes: ["id", "name", "image"]
    });

    const formattedMessage = {
      id: chatMessage.id,
      senderId: chatMessage.senderId,
      receiverId: chatMessage.receiverId,
      appointmentId: chatMessage.appointmentId,
      message: chatMessage.message,
      messageType: chatMessage.messageType,
      isRead: chatMessage.isRead,
      attachmentUrl: chatMessage.attachmentUrl,
      attachmentType: chatMessage.attachmentType,
      attachmentName: chatMessage.attachmentName,
      attachmentSize: chatMessage.attachmentSize,
      createdAt: chatMessage.createdAt,
      sender: sender ? {
        id: sender.id,
        name: sender.name,
        image: sender.image
      } : null
    };

    // Push notification: doctor/admin -> patient chat message
    try {
      if ((req.user.role === "doctor" || req.user.role === "admin") && sender) {
        const receiverUser = await User.findByPk(parseInt(receiverId, 10), { attributes: ["id", "role", "fcmToken"] });
        if (receiverUser && receiverUser.role === "patient" && receiverUser.fcmToken) {
          const preview = chatMessage.message || (chatMessage.attachmentUrl ? "Sent an attachment" : "New message");
          await admin.messaging().send({
            token: receiverUser.fcmToken,
            notification: {
              title: `${req.user.role === "admin" ? "Support" : "Dr. " + sender.name}: New Message`,
              body: preview.length > 100 ? preview.slice(0, 100) + "..." : preview,
            },
            data: {
              type: "chat_message",
              senderId: String(currentUserId),
              appointmentId: chatMessage.appointmentId ? String(chatMessage.appointmentId) : "",
              referenceId: String(chatMessage.id),
              senderImage: sender?.image || "",
            },
          });
          console.log(`🔔 Push notification sent to patient ${receiverUser.id}`);
        }
      }
    } catch (pushErr) {
      console.error("FCM push error (REST):", pushErr.message);
    }

    return res.status(200).json({
      status: 1,
      message: "Message sent successfully",
      data: formattedMessage
    });
  } catch (error) {
    console.error("❌ Error sending message:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get appointment details for chat context
exports.getAppointmentContext = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const { otherUserId } = req.params;

    if (!otherUserId) {
      return res.status(400).json({
        status: 0,
        message: "Other User ID is required"
      });
    }

    // Convert otherUserId to integer
    const numericOtherUserId = parseInt(otherUserId, 10);

    let appointment = null;
    const role = req.user.role;

    if (role === "patient") {
      const patient = await Patient.findOne({ where: { userId: currentUserId } });
      if (patient) {
        appointment = await Appointment.findOne({
          where: { 
            patientId: patient.id,
            doctorId: numericOtherUserId
          },
          include: [
            { model: Doctor, as: "doctor", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] },
            { model: Patient, as: "patient", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] }
          ],
          order: [["appointmentDate", "DESC"]]
        });
      }
    } else if (role === "doctor") {
      const doctor = await Doctor.findOne({ where: { userId: currentUserId } });
      if (doctor) {
        appointment = await Appointment.findOne({
          where: { 
            doctorId: doctor.id,
            patientId: numericOtherUserId
          },
          include: [
            { model: Doctor, as: "doctor", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] },
            { model: Patient, as: "patient", include: [{ model: User, as: "user", attributes: ["id", "name", "image"] }] }
          ],
          order: [["appointmentDate", "DESC"]]
        });
      }
    }

    if (!appointment) {
      return res.status(200).json({
        status: 1,
        message: "No appointment found",
        data: null
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Appointment context retrieved successfully",
      data: appointment
    });
  } catch (error) {
    console.error("❌ Error fetching appointment context:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};

// Get prescription templates
exports.getPrescriptionTemplates = async (req, res) => {
  try {
    const templates = [
      {
        id: 1,
        name: "General Consultation",
        template: "Based on our consultation, I recommend the following:\n\n📋 Diagnosis: {diagnosis}\n💊 Medication: {medication}\n📅 Dosage: {dosage}\n⏰ Frequency: {frequency}\n📝 Notes: {notes}",
        category: "general"
      },
      {
        id: 2,
        name: "Symptom Follow-up",
        template: "Follow-up for {symptom}:\n\n📊 Current Status: {status}\n🔄 Changes since last visit: {changes}\n🎯 Treatment Plan: {treatment}\n⚠️ Watch for: {warnings}",
        category: "followup"
      },
      {
        id: 3,
        name: "Lab Results Review",
        template: "Lab Results Review:\n\n🔬 Test: {test_name}\n📈 Result: {result}\n📊 Normal Range: {normal_range}\n💡 Interpretation: {interpretation}\n📋 Next Steps: {next_steps}",
        category: "lab"
      },
      {
        id: 4,
        name: "Dietary Recommendations",
        template: "Dietary Recommendations:\n\n🥗 Foods to Include: {include_foods}\n🚫 Foods to Avoid: {avoid_foods}\n💧 Water Intake: {water_intake}\n🍽️ Meal Timing: {meal_timing}\n📝 Special Notes: {special_notes}",
        category: "diet"
      },
      {
        id: 5,
        name: "Lifestyle Changes",
        template: "Lifestyle Recommendations:\n\n🏃 Exercise: {exercise}\n😴 Sleep: {sleep}\n🧘 Stress Management: {stress_management}\n🚭 Habits to Change: {habits}\n📅 Follow-up: {followup_date}",
        category: "lifestyle"
      }
    ];

    return res.status(200).json({
      status: 1,
      message: "Prescription templates retrieved successfully",
      data: templates
    });
  } catch (error) {
    console.error("❌ Error fetching prescription templates:", error);
    return res.status(500).json({ 
      status: 0, 
      message: "Internal server error" 
    });
  }
};
